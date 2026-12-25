import {Array as EffectArray, Effect, FileSystem, Path, String as EffectString} from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import {runCommand, shellQuote} from '../utils.js';
import {isShareableMemoryPath, shownPath} from './core.js';
import {gitRequired} from './git.js';
import type {ShareClone} from './remote_positions.js';

/** The header lines that each edit of a memory changes, so they always differ between two edits. */
const HEADER_TIMES = ['timestamp', 'updated_at'];

/** Gives each version the later header times of the two edits, so that Git compares only the other lines. */
const withLaterTimes = (versions: readonly string[]): readonly string[] =>
  EffectArray.reduce(HEADER_TIMES, versions, (current, key) => {
    // The header ends at the first empty line. The body can have such a line too.
    const line = new RegExp(`^((?:.+\\n)*?${key}: )(.+)`, 'u');
    const [ours, , theirs] = EffectArray.map(current, text => line.exec(text)?.[2]);
    if (ours === undefined || theirs === undefined) return current;
    const later = Date.parse(theirs) > Date.parse(ours) ? theirs : ours;
    return EffectArray.map(current, text => {
      const [, before = '', time = ''] = line.exec(text) ?? [];
      return `${before}${time === '' ? '' : later}${EffectString.slice(before.length + time.length)(text)}`;
    });
  });

/** The conflicts of a stopped rebase: for each path the blobs of its versions by stage, without links and executable files. */
const unmergedVersions = Effect.fn('share.unmergedVersions')(function* (worktree: string) {
  const versions = new Map<string, Map<string, string>>();
  for (const entry of EffectString.split('\0')(yield* gitRequired(worktree, ['ls-files', '--unmerged', '-z']))) {
    const [, mode, blob, stage, file] = /^(\d+) ([0-9a-f]+) ([123])\t(.+)$/su.exec(entry) ?? [];
    if (file === undefined || blob === undefined || stage === undefined) continue;
    const blobs = versions.get(file) ?? new Map<string, string>();
    if (mode === '100644') blobs.set(stage, blob);
    versions.set(file, blobs);
  }
  return versions;
});

/**
 * Finishes a rebase that stopped because two people changed the same memory. Both edits always change the times in the
 * header, so Git reports a conflict there also when the texts do not touch. Returns false, with the rebase still open,
 * when two edits changed the same text: a person has to choose.
 */
export const mergeMemoryEdits = Effect.fn('share.mergeMemoryEdits')(function* ({gitDir, worktree}: ShareClone) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // GIT_EDITOR wins over core.editor.
  const env = {...(yield* SystemInfo).environment(), GIT_EDITOR: 'true'};
  // Git deletes this directory at the end of the rebase, so no text of a memory stays there.
  const names = EffectArray.map(['ours', 'base', 'theirs'], name =>
    path.join(gitDir, 'rebase-merge', `threadnote-${name}`),
  );
  while (true) {
    const conflicts = yield* unmergedVersions(worktree);
    if (conflicts.size === 0) return false;
    for (const [file, blobs] of conflicts) {
      if (!isShareableMemoryPath(file) || blobs.size !== 3) return false;
      const [ours = '', base = '', theirs = ''] = yield* Effect.forEach(['2', '1', '3'], stage =>
        gitRequired(worktree, ['cat-file', 'blob', blobs.get(stage) ?? '']),
      ).pipe(Effect.map(withLaterTimes));
      // Not UTF-8: the merge would change bytes.
      if (EffectArray.some([ours, base, theirs], EffectString.includes('\uFFFD'))) return false;
      yield* Effect.forEach([ours, base, theirs], (text, index) => fs.writeFileString(names[index], text));
      // Writes the result over the first file. The exit code is the number of conflicts.
      const merged = yield* runCommand('git', ['merge-file', '--quiet', ...names], {allowFailure: true});
      if (merged.exitCode !== 0) return false;
      yield* fs.copyFile(names[0], path.join(worktree, file));
      yield* gitRequired(worktree, ['add', '--', `:(top,literal)${file}`]);
    }
    const next = yield* runCommand('git', ['-C', worktree, 'rebase', '--continue'], {allowFailure: true, env});
    if (next.exitCode === 0) return true;
  }
});

/** What a person does with a rebase that stopped, with the files that still have a conflict. */
export const openRebaseSteps = Effect.fn('share.openRebaseSteps')(function* (worktree: string, team: string) {
  const files = [...(yield* unmergedVersions(worktree)).keys()];
  const git = `git -C ${shellQuote(worktree)}`;
  const resolve =
    files.length === 0
      ? ''
      : `edit each file with a conflict there, so that only the text to keep stays (${EffectArray.join(EffectArray.map(EffectArray.take(files, 5), shownPath), ', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}); run \`${git} add -u\`; then `;
  return `To finish it: ${resolve}run \`${git} -c core.editor=true rebase --continue\`, and then \`threadnote share sync --team ${team}\`. To go back to your version: run \`${git} rebase --abort\`.`;
});
