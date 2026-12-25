import {Array as EffectArray, Effect, FileSystem, Path, Predicate, String as EffectString} from 'effect';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {syncWritableFile} from '@threadnote/platform/file/durability';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import {ResourceStore} from '@threadnote/store/resource-store';
import type {ShareRuntime, ShareTeamConfig} from '../types.js';
import {runCommand} from '../utils.js';
import {
  isSharedArtifactUri,
  isShareFile,
  NATIVE_RESOURCE_BACKEND,
  readSharedInboundFileContent,
  resourceExistsStrict,
  resourceStoreLocation,
  sharedMemoryContentsEquivalent,
  ShareOperationError,
  walkMemoryFiles,
  workfileToResourceUri,
  writeMemoryFileChecked,
} from './core.js';
import {gitOutput, gitRequired, parseCatFileBatch, SHARE_GIT_MAX_BLOB_BYTES} from './git.js';
import {openShareClone, type ShareClone} from './remote_positions.js';

const READ_SETTING = ['config', '--type=bool', '--get', 'core.autocrlf'];
/**
 * A regular file that Git stores with LF, and that the team does not want with CRLF. `H` leaves out an unmerged file and
 * one with a flag of the user. A path that is not UTF-8 has U+FFFD here, and with it the index would get a new file.
 */
const LF_ENTRY = /^H (100\d{3} ([0-9a-f]{40,64}) 0\t)i\/lf +w\/(\S*) +attr\/(?![^\t]*eol=crlf)[^\t]*\t([^\ufffd]+)$/u;

/** Git for Windows sets `core.autocrlf=true`. This gives the settings for a new clone that keep LF, as the notes have. */
export const cloneLineEndings = (gitdir: string) =>
  // The directory does not exist yet, so Git reads no settings of a repository around the current directory.
  Effect.map(runCommand('git', ['--git-dir', gitdir, ...READ_SETTING], {allowFailure: true}), ({stdout}) =>
    EffectString.trim(stdout) === 'true' ? ['core.autocrlf=input'] : [],
  );

const listLfFiles = Effect.fn('share.listLfFiles')(function* (worktree: string) {
  const text = yield* gitRequired(worktree, ['ls-files', '-v', '-s', '--eol', '-z']);
  return EffectArray.flatMap(EffectString.split('\0')(text), line => {
    const [, entry = '', blob = '', ending = '', name = ''] = LF_ENTRY.exec(line) ?? [];
    return name === '' ? [] : [{blob, crlf: ending === 'crlf' || ending === 'mixed', entry: `${entry}${name}\0`, name}];
  });
});

/**
 * Git takes a file with another size than in the index as changed. This removes the sizes, so Git compares the content.
 * The list is new each time: a Git command of the user can have changed the index.
 */
const forgetSizes = Effect.fn('share.forgetSizes')(function* (worktree: string) {
  const entries = EffectArray.map(yield* listLfFiles(worktree), ({entry}) => entry);
  yield* gitRequired(worktree, ['update-index', '-z', '--index-info'], {input: EffectArray.join(entries, '')});
});

/** True for an older clone on Windows. Its conversion can have stopped, so this also makes its Git status correct. */
export const refreshOldClone = Effect.fn('share.refreshOldClone')(function* (worktree: string) {
  if ((yield* gitOutput(worktree, READ_SETTING, false)) !== 'true') return false;
  yield* forgetSizes(worktree);
  return true;
});

/**
 * Gives such a clone LF, and the store the same texts. The clone has no uncommitted change, and the caller holds the lock
 * of the shared repositories. The setting comes last, so after a stop or a failed file the next sync does it all again.
 */
export const convertLineEndings = Effect.fn('share.convertLineEndings')(function* (
  config: ShareRuntime,
  team: ShareTeamConfig,
) {
  const filesDone = yield* convertFiles(yield* openShareClone(team.worktree));
  yield* forgetSizes(team.worktree);
  const storeDone = yield* convertStore(config, team);
  if (filesDone && storeDone)
    yield* gitRequired(team.worktree, ['config', '--local', '--replace-all', 'core.autocrlf', 'input']);
});

const convertFiles = Effect.fn('share.convertFiles')(function* (clone: ShareClone) {
  const files = EffectArray.filter(yield* listLfFiles(clone.worktree), ({crlf}) => crlf);
  const blobs = [...new Set(EffectArray.map(files, ({blob}) => blob))];
  // Too much text for one answer must not stop each sync.
  const {stdout} = yield* runBinaryCommandEffect('git', ['-C', clone.worktree, 'cat-file', '--batch'], {
    input: new TextEncoder().encode(`${EffectArray.join(blobs, '\n')}\n`),
    maxOutputBytes: SHARE_GIT_MAX_BLOB_BYTES,
  }).pipe(Effect.orElseSucceed(() => ({stdout: new Uint8Array()})));
  const contents = parseCatFileBatch(stdout, blobs);
  const done = yield* Effect.forEach(files, ({blob, name}) => convertFile(clone, name, contents?.get(blob)));
  return EffectArray.every(done, Boolean);
});

/** Replaces a file that differs from its blob only in CRLF. False when the file could not be read or replaced. */
const convertFile = Effect.fn('share.convertFile')(function* (clone: ShareClone, name: string, blob?: Uint8Array) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(clone.worktree, name);
  // Not in the worktree, where the next sync would commit what a crash leaves.
  const temporary = path.join(clone.gitDir, 'threadnote-line-endings.new');
  return yield* Effect.gen(function* () {
    if (blob === undefined) return false;
    if (!(yield* isShareFile(clone.worktree, file))) return true;
    yield* fs.writeFile(temporary, blob);
    yield* syncWritableFile(fs, temporary);
    yield* fs.chmod(temporary, (yield* fs.stat(file)).mode & 0o777);
    // Last, because an editor can save the file at any time.
    const bytes = yield* fs.readFile(file);
    const converted = bytes.filter((byte, index) => byte !== 0x0d || bytes[index + 1] !== 0x0a);
    // Another text is an edit of this moment, or an attribute such as `ident` changes it. Git handles both.
    if (converted.length === blob.length && converted.every((byte, index) => byte === blob[index]))
      yield* fs.rename(temporary, file);
    return true;
  }).pipe(
    Effect.orElseSucceed(() => false),
    Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)),
  );
});

/** Gives a store copy with CRLF the text of its file, but not one with an edit. False when a read or a write failed. */
const convertStore = Effect.fn('share.convertStore')(function* (config: ShareRuntime, team: ShareTeamConfig) {
  const fs = yield* FileSystem.FileSystem;
  const store = yield* ResourceStore;
  const changed: string[] = [];
  const done = yield* Effect.forEach(yield* walkMemoryFiles(team.worktree), file =>
    Effect.gen(function* () {
      const uri = yield* workfileToResourceUri(config, team, file);
      if (!(yield* resourceExistsStrict(NATIVE_RESOURCE_BACKEND, config, uri))) return true;
      const read = store.read(resourceStoreLocation(config), uri);
      const stored = yield* read;
      if (!EffectString.includes('\r\n')(stored)) return true;
      const shared = yield* readSharedInboundFileContent(uri, team.worktree, file);
      // An older store copy of a note can have a trailer or a last line break that the shared text does not have.
      const same = isSharedArtifactUri(uri)
        ? EffectString.replaceAll('\r\n', '\n')(stored) === shared
        : sharedMemoryContentsEquivalent(stored, shared);
      if (!same) return true;
      const unchanged = Effect.flatMap(read, current =>
        current === stored ? Effect.void : ShareOperationError.make({message: `${uri} changed.`}),
      );
      changed.push(uri);
      yield* withMemoryUriLocks(
        fs,
        config.agentContextHome,
        [uri],
        writeMemoryFileChecked(config, NATIVE_RESOURCE_BACKEND, uri, shared, 'replace', false, unchanged),
      );
      return true;
    }).pipe(
      // The store cannot have the name, or it refuses the text, or the text is new. The sync handles that.
      Effect.catch(error =>
        Effect.succeed(
          Predicate.isTagged(error, 'ShareOperationError') || Predicate.isTagged(error, 'ResourcePathUnsafe'),
        ),
      ),
    ),
  );
  if (changed.length > 0) yield* refreshRecallDerivedIndexesAfterCanonicalMutation(config, changed);
  return EffectArray.every(done, Boolean);
});
