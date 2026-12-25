import {Effect, Option} from 'effect';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {assertMemoryDocumentSchemaWritable, type MemoryMetadata, type MemoryRecord} from '@threadnote/memory/document';
import {nameKey} from '@threadnote/store/resource-segment';
import {memoryCitesOnlyOtherRepositories} from '../context_brief/memory_evidence.js';
import {isInSharedNamespace, sharedReplacementNames} from '../share/index.js';
import {resolveWorkspaceRepoName} from '../utils.js';
import {
  attemptSync,
  localMemoryPathForUri,
  MemoryOperationError,
  NATIVE_RESOURCE_BACKEND,
  readTextIfExists,
  resourceExists,
} from './migrations.js';
import {otherNoteNameRefusal, readStoredNote, shownName} from './note_address.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';

/**
 * True when all code citations of the note name other remote repositories than the one of the caller. A preference is
 * for all repositories.
 */
export const isNoteFromOtherRepository = Effect.fn('memory.isNoteFromOtherRepository')(function* (
  {metadata: {codeCitations = [], kind}}: MemoryRecord,
  callerCwd: string | undefined,
) {
  if (callerCwd === undefined || codeCitations.length === 0) return false;
  const identity = yield* resolveRepositoryIdentity(callerCwd).pipe(Effect.option);
  return (
    Option.isSome(identity) &&
    identity.value.remoteIdentity !== undefined &&
    memoryCitesOnlyOtherRepositories({codeCitations, kind}, identity.value.repositoryId)
  );
});

const isSameProject = (left: string | undefined, right: string | undefined) =>
  left !== undefined && right !== undefined && nameKey(left) === nameKey(right);

/** `otherNoteNameRefusal`, also for a shared note: that one always stays at its address. */
export const storedNoteNameRefusal = (config: RuntimeConfig, stored: MemoryRecord, requested: MemoryMetadata) =>
  otherNoteNameRefusal(
    stored,
    isInSharedNamespace(config, stored.uri)
      ? {...requested, ...sharedReplacementNames(config, stored.uri, stored.metadata, requested)}
      : requested,
  );

/** The refusal of a new note when its address is in use. `replaceWith` is how this caller names a note to replace. */
export const existingNoteRefusal = Effect.fn('memory.existingNoteRefusal')(function* (
  config: RuntimeConfig,
  existing: MemoryRecord,
  requested: MemoryMetadata,
  options: {readonly callerCwd?: string; readonly replaceWith: string},
) {
  const otherName = storedNoteNameRefusal(config, existing, requested);
  if (otherName !== undefined) return otherName;
  const {metadata, uri} = existing;
  if (yield* isNoteFromOtherRepository(existing, options.callerCwd)) {
    const repository = yield* resolveWorkspaceRepoName({cwd: options.callerCwd, includeProcessCwd: false});
    // The repository ID follows the remote address, so a repository that moved has the same name and another ID.
    if (metadata.project !== undefined && isSameProject(metadata.project, repository))
      return (
        `Memory ${uri} already exists. It has code links to another repository address. Nothing was saved. ` +
        `If this repository moved, read the note, then ${options.replaceWith} and name the project ${shownName(metadata.project)}. ` +
        `If this is another repository with the same name, use another topic or project.`
      );
    return `Memory ${uri} already exists and belongs to another repository. Nothing was saved. Do not replace it: save this note with another topic or project.`;
  }
  const spelling =
    metadata.topic === undefined || metadata.topic === requested.topic
      ? ''
      : ` with the topic ${shownName(metadata.topic)}`;
  const hasNoProject = metadata.project === undefined && metadata.kind !== 'preference';
  return (
    `Memory ${uri} already exists${spelling}${hasNoProject ? '. It has no project, so it can belong to another repository' : ''}. ` +
    `Nothing was saved. Read it first. If it is the same note, ${options.replaceWith} to update it. ` +
    `If it is not, use another topic${hasNoProject ? ' or a project' : ''}.`
  );
});

/**
 * The refusal of a replacement that an agent or a person writes, when it would remove a note about something else.
 * Only a call that names the project of the stored note can replace a note of another repository.
 */
export const replacementRefusal = Effect.fn('memory.replacementRefusal')(function* (
  config: RuntimeConfig,
  replaced: MemoryRecord | undefined,
  requested: MemoryMetadata,
  /** `project` is the one that the call names. */
  options: {readonly callerCwd?: string; readonly project?: string},
) {
  if (replaced === undefined) return undefined;
  const otherName = storedNoteNameRefusal(config, replaced, requested);
  if (otherName !== undefined) return otherName;
  const {metadata, uri} = replaced;
  if (
    isSameProject(options.project, metadata.project) ||
    !(yield* isNoteFromOtherRepository(replaced, options.callerCwd))
  )
    return undefined;
  const repository = yield* resolveWorkspaceRepoName({cwd: options.callerCwd, includeProcessCwd: false});
  if (metadata.project !== undefined && isSameProject(metadata.project, repository))
    return (
      `Memory ${uri} was not changed. It has code links to another repository address. ` +
      `If this repository moved, or you want to change that note, name its project: ${shownName(metadata.project)}. ` +
      `For a different note, use another topic.`
    );
  const owner = metadata.project === undefined ? '' : ` (project ${shownName(metadata.project)})`;
  return (
    `Memory ${uri} belongs to another repository${owner}. ` +
    `${repository === undefined ? '' : `This repository is ${shownName(repository)}. `}Nothing was saved. ` +
    `Save this note with another topic.` +
    (metadata.project === undefined
      ? ''
      : ` Only if the user wants to change that note, name its project: ${shownName(metadata.project)}.`)
  );
});

export const assertPersonalMemoryDestinationWritable = Effect.fn('memory.assertPersonalMemoryDestinationWritable')(
  function* (
    config: RuntimeConfig,
    memoryUri: string,
    replaceUri: string | undefined,
    requested: MemoryMetadata,
    callerCwd: string | undefined,
  ) {
    if (!(yield* resourceExists(NATIVE_RESOURCE_BACKEND, config, memoryUri))) return undefined;
    const destination = yield* readStoredNote(config, memoryUri);
    if (!destination) {
      return yield* MemoryOperationError.make({
        message: `Existing destination ${memoryUri} is not a readable canonical memory.`,
      });
    }
    yield* attemptSync(() => assertMemoryDocumentSchemaWritable(destination.content));
    if (!replaceUri) {
      return yield* MemoryOperationError.make({
        message: yield* existingNoteRefusal(config, destination, requested, {
          callerCwd,
          replaceWith: `run again with --replace ${memoryUri}`,
        }),
      });
    }
    if (replaceUri !== memoryUri) {
      return yield* MemoryOperationError.make({message: `Replacement destination already exists: ${memoryUri}.`});
    }
    return destination;
  },
);

export const assertCurrentReplacementWritable = Effect.fn('memory.assertCurrentReplacementWritable')(function* (
  config: RuntimeConfig,
  replaceUri: string,
  expectedContent: string | undefined,
  alreadyRead?: MemoryRecord,
) {
  const current = alreadyRead ?? (yield* readStoredNote(config, replaceUri));
  if (!current) return yield* MemoryOperationError.make({message: `Memory ${replaceUri} no longer exists.`});
  yield* attemptSync(() => assertMemoryDocumentSchemaWritable(current.content));
  if (expectedContent !== undefined && current.content !== expectedContent) {
    return yield* MemoryOperationError.make({
      message: `Memory ${replaceUri} changed while its replacement was being prepared. Retry the update.`,
    });
  }
  return current;
});

/** Exact raw-byte CAS for callers whose source text must not change at rewrite time. */
export const assertCurrentReplacementRawContent = Effect.fn('memory.assertCurrentReplacementRawContent')(function* (
  config: RuntimeConfig,
  replaceUri: string,
  expectedRawContent: string,
) {
  const path = yield* localMemoryPathForUri(config, replaceUri);
  const current = path ? yield* readTextIfExists(path) : undefined;
  if (current === undefined) {
    return yield* MemoryOperationError.make({message: `Memory ${replaceUri} no longer exists.`});
  }
  if (current !== expectedRawContent) {
    return yield* MemoryOperationError.make({
      message: `Memory ${replaceUri} changed while its replacement was being prepared. Retry the update.`,
    });
  }
});
