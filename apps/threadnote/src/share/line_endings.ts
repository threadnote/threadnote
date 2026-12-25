import {Array as EffectArray, Effect, FileSystem, Path, Predicate, String as EffectString} from 'effect';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {syncWritableFile} from '@threadnote/platform/file/durability';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import {ResourceStore} from '@threadnote/store/resource-store';
import type {ShareRuntime, ShareTeamConfig} from '../types.js';
import {runCommand} from '../utils.js';
import {
  isShareFile,
  NATIVE_RESOURCE_BACKEND,
  readSharedInboundFileContent,
  resourceStoreLocation,
  ShareOperationError,
  walkMemoryFiles,
  workfileToResourceUri,
  writeMemoryFileChecked,
} from './core.js';
import {
  GIT_SUBMODULES_AS_ENTRIES,
  gitOutput,
  gitRequired,
  isShareGitOperationInProgress,
  parseCatFileBatch,
  SHARE_GIT_MAX_BLOB_BYTES,
} from './git.js';
import {openShareClone, type ShareClone} from './remote_positions.js';

const READ_SETTING = ['config', '--type=bool', '--get', 'core.autocrlf'];
/**
 * A regular file that Git stores with LF. `H` leaves out an unmerged file and one with a flag of the user. A path that is
 * not UTF-8 has U+FFFD here, and with it the index would get a new file.
 */
const LF_ENTRY = /^H (100\d{3} ([0-9a-f]{40,64}) 0\t)i\/lf +w\/(\S*) +attr\/([^\t]*)\t([^\ufffd]+)$/u;
/** Git itself writes CRLF for the file, or it does not convert the file, so CRLF there is an edit. */
const KEPT_ATTRIBUTES = /-text|eol=crlf/u;

const NOT_CONVERTED = ['InvalidResourceId', 'ResourceNotFound', 'ResourcePathUnsafe', 'ShareOperationError'];

const sameBytes = (left: Uint8Array, right: Uint8Array | undefined) =>
  left.length === right?.length && left.every((byte, index) => byte === right[index]);

/** Git for Windows sets `core.autocrlf=true`. This gives the settings for a new clone that keep LF, as the notes have. */
export const cloneLineEndings = (gitdir: string) =>
  // The directory does not exist yet, so Git reads no settings of a repository around the current directory.
  Effect.map(runCommand('git', ['--git-dir', gitdir, ...READ_SETTING], {allowFailure: true}), ({stdout}) =>
    EffectString.trim(stdout) === 'true' ? ['core.autocrlf=input'] : [],
  );

/**
 * Gives an older clone LF, and the store the same texts. Changes no file with an edit. The setting comes last, so after
 * an interruption the next sync does all of it again. Returns true when a file has to wait, for example for the commit
 * of its edit. The caller holds the lock of the shared repositories.
 */
export const keepLineEndings = Effect.fn('share.keepLineEndings')(function* (
  config: ShareRuntime,
  team: ShareTeamConfig,
) {
  const {worktree} = team;
  if ((yield* gitOutput(worktree, READ_SETTING, false)) !== 'true') return false;
  if (yield* isShareGitOperationInProgress('git', worktree)) return false;
  const filesDone = yield* convertFiles(yield* openShareClone(worktree));
  const storeDone = yield* convertStore(config, team);
  if (!filesDone || !storeDone) return true;
  yield* gitRequired(worktree, ['config', '--local', '--replace-all', 'core.autocrlf', 'input']);
  return false;
});

const convertFiles = Effect.fn('share.convertFiles')(function* (clone: ShareClone) {
  const list = (...args: readonly string[]) =>
    Effect.map(gitRequired(clone.worktree, args), text => EffectArray.filter(EffectString.split('\0')(text), Boolean));
  const staged = new Set(
    yield* list('diff', '--cached', '--name-only', '--no-renames', GIT_SUBMODULES_AS_ENTRIES, '-z'),
  );
  const entries = EffectArray.flatMap(yield* list('ls-files', '-v', '-s', '--eol', '-z'), line => {
    const [, entry = '', blob = '', ending = '', attributes = '', name = ''] = LF_ENTRY.exec(line) ?? [];
    return name === '' || KEPT_ATTRIBUTES.test(attributes) ? [] : [{blob, ending, entry: `${entry}${name}\0`, name}];
  });
  const candidates = EffectArray.filter(entries, ({ending}) => ending === 'crlf' || ending === 'mixed');
  const blobs = [...new Set(EffectArray.map(candidates, ({blob}) => blob))];
  const {stdout} = yield* runBinaryCommandEffect('git', ['-C', clone.worktree, 'cat-file', '--batch'], {
    input: new TextEncoder().encode(`${EffectArray.join(blobs, '\n')}\n`),
    maxOutputBytes: SHARE_GIT_MAX_BLOB_BYTES,
  });
  const contents = parseCatFileBatch(stdout, blobs);
  const done = yield* Effect.forEach(candidates, ({blob, name}) =>
    staged.has(name) ? Effect.succeed(false) : convertFile(clone, name, contents?.get(blob)),
  );
  // Git takes a file with another size as changed. This removes the size from the index, so Git compares the content.
  // It has every file, because an earlier conversion can have stopped before this step.
  const reset = EffectArray.flatMap(entries, ({entry, name}) => (staged.has(name) ? [] : [entry]));
  yield* gitRequired(clone.worktree, ['update-index', '-z', '--index-info'], {input: EffectArray.join(reset, '')});
  return EffectArray.every(done, Boolean);
});

/** Replaces a file that differs from its blob only in CRLF. False for a file with an edit, or that is in use. */
const convertFile = Effect.fn('share.convertFile')(function* (clone: ShareClone, name: string, blob?: Uint8Array) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(clone.worktree, name);
  // Not in the worktree, where the next sync would commit what a crash leaves.
  const temporary = path.join(clone.gitDir, 'threadnote-line-endings.new');
  return yield* Effect.gen(function* () {
    if (blob === undefined || !(yield* isShareFile(clone.worktree, file))) return false;
    const {mode} = yield* fs.stat(file);
    const original = yield* fs.readFile(file);
    const converted = original.filter((byte, index) => byte !== 0x0d || original[index + 1] !== 0x0a);
    if (!sameBytes(converted, blob)) return false;
    yield* fs.writeFile(temporary, blob);
    yield* syncWritableFile(fs, temporary);
    yield* fs.chmod(temporary, mode & 0o777);
    // An editor can have saved the file since.
    if (!sameBytes(yield* fs.readFile(file), original)) return false;
    yield* fs.rename(temporary, file);
    return true;
  }).pipe(
    Effect.orElseSucceed(() => false),
    Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)),
  );
});

/** Gives a store copy the text of its file when only CRLF differs. False when a copy could not be read or written. */
const convertStore = Effect.fn('share.convertStore')(function* (config: ShareRuntime, team: ShareTeamConfig) {
  const fs = yield* FileSystem.FileSystem;
  const store = yield* ResourceStore;
  const changed: string[] = [];
  const done = yield* Effect.forEach(yield* walkMemoryFiles(team.worktree), file =>
    Effect.gen(function* () {
      const uri = yield* workfileToResourceUri(config, team, file);
      const read = store.read(resourceStoreLocation(config), uri);
      const stored = yield* read;
      if (!EffectString.includes('\r\n')(stored)) return true;
      const shared = yield* readSharedInboundFileContent(uri, team.worktree, file);
      if (EffectString.replaceAll('\r\n', '\n')(stored) !== shared) return true;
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
      // The store does not have the note, or its text is refused or new. The sync handles that.
      Effect.catch(error => Effect.succeed(EffectArray.some(NOT_CONVERTED, tag => Predicate.isTagged(error, tag)))),
    ),
  );
  if (changed.length > 0) yield* refreshRecallDerivedIndexesAfterCanonicalMutation(config, changed);
  return EffectArray.every(done, Boolean);
});
