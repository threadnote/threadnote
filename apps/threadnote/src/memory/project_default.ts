import {Effect} from 'effect';
import type {MemoryMetadata} from '@threadnote/memory/document';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {resolveWorkspaceRepoName} from '../utils.js';
import {isNoteFromOtherRepository} from './destination_guard.js';
import {normalizeOptionalMetadata} from './migrations.js';
import {memoryUriFor, readStoredNote} from './note_address.js';

/** Notes about one repository. A preference is for all repositories, and a smoke note is a test. */
export const REPOSITORY_KINDS: ReadonlySet<string> = new Set(['durable', 'handoff', 'incident']);

type ReplacedNote = Pick<MemoryMetadata, 'kind' | 'project'>;

/**
 * The project of a saved note. An explicit project wins, then the project of the `replaced` note. A replaced durable or
 * incident note without a project stays without one, so a replacement never moves it. Otherwise a durable note, an
 * incident or a handoff takes the repository name of the caller's cwd, so notes of repositories with different names do
 * not share one address. Without a caller cwd, or outside a repository, the note has no project.
 */
export const resolveMemoryProject = Effect.fn('memory.resolveMemoryProject')(function* (options: {
  readonly callerCwd?: string;
  readonly kind?: string;
  readonly project?: string;
  readonly replaced?: ReplacedNote;
}) {
  const {callerCwd, kind = 'durable', replaced} = options;
  const known = normalizeOptionalMetadata(options.project) ?? normalizeOptionalMetadata(replaced?.project);
  const staysWithout = kind !== 'handoff' && (replaced?.kind === 'durable' || replaced?.kind === 'incident');
  if (known !== undefined || staysWithout || !callerCwd || !REPOSITORY_KINDS.has(kind)) return known;
  return yield* resolveWorkspaceRepoName({cwd: callerCwd, includeProcessCwd: false});
});

/**
 * One line about an older note with the same topic and no project, for a new note that got its project from the
 * repository. Earlier versions stored such notes without a project. The save is complete, so this never fails.
 */
export const olderNoteWithoutProject = Effect.fn('memory.olderNoteWithoutProject')(
  function* (
    config: RuntimeConfig,
    saved: Pick<MemoryMetadata, 'kind' | 'project' | 'status' | 'topic'>,
    options: {readonly callerCwd?: string; readonly project?: string; readonly replaceUri?: string},
  ) {
    if (
      normalizeOptionalMetadata(options.project) !== undefined ||
      options.replaceUri !== undefined ||
      saved.project === undefined ||
      saved.topic === undefined ||
      saved.status !== 'active' ||
      (saved.kind !== 'durable' && saved.kind !== 'incident')
    )
      return undefined;
    const uri = yield* memoryUriFor(config, '', {kind: saved.kind, status: 'active', topic: saved.topic});
    const older = yield* readStoredNote(config, uri);
    if (
      older === undefined ||
      older.metadata.project !== undefined ||
      older.metadata.status !== 'active' ||
      (yield* isNoteFromOtherRepository(older, options.callerCwd))
    )
      return undefined;
    return {
      text: `An older note with this topic has no project: ${uri}. It was not changed, and it can be out of date.`,
      uri,
    };
  },
  Effect.catchDefect(Effect.fail),
  Effect.orElseSucceed(() => undefined),
);
