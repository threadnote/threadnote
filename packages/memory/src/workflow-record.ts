import {Array as EffectArray, Effect, FileSystem, Option, Path, Record as EffectRecord, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {replaceFileWithReaders} from '@threadnote/platform/file/replace';
import {threadnoteStorageLayout} from '@threadnote/store/layout';
import {canonicalResourceUri, resourceIdIsWithin} from '@threadnote/store/resource-id';
import {uriSegment} from '@threadnote/store/resource-segment';

interface WorkflowRecordMark {
  readonly sourceAgentClient?: string | undefined;
  readonly sourceSessionId?: string | undefined;
  readonly topic?: string | undefined;
}

const NATIVE_RUN_SESSION = /^native-v1-/u;
const LEGACY_RUN_SESSION = /^[0-9a-f]{32}$/u;
const ARCHITECTURE_TOPIC = /^workflow-.+-architecture$/u;
const LINEAGE_TOPIC = /^workflow-.+-lineage-v\d+$/u;

/**
 * Tell a file that a workflow run owns from a memory that an agent or a person wrote. The mark is the client and the
 * session that the workflow writers set, so a note with a similar name never matches. A lineage record has no session;
 * it needs the client and its own topic form.
 */
export const isWorkflowRunArtifact = (metadata: WorkflowRecordMark): boolean => {
  if (metadata.sourceAgentClient === 'threadnote-portable-plan') return true;
  if (metadata.sourceAgentClient !== 'threadnote') return false;
  return metadata.sourceSessionId === undefined
    ? metadata.topic !== undefined && LINEAGE_TOPIC.test(metadata.topic)
    : NATIVE_RUN_SESSION.test(metadata.sourceSessionId) || LEGACY_RUN_SESSION.test(metadata.sourceSessionId);
};

/** A run file that is only state. The architecture closeout tells what was built, so it stays a normal memory. */
export const isWorkflowRunRecord = (metadata: WorkflowRecordMark): boolean =>
  isWorkflowRunArtifact(metadata) && !(metadata.topic !== undefined && ARCHITECTURE_TOPIC.test(metadata.topic));

interface WorkflowRecordRuntime {
  readonly account: string;
  readonly agentContextHome: string;
  readonly user: string;
}

const HEADER_BYTES = 4096;
const IDENTITY_CACHE_FILE = '.identities.json';

/** Read the identity fields from the start of a memory file. The complete document is not parsed. */
export const readMemoryFileHeader = Effect.fn('memory.readFileHeader')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(file, {flag: 'r'});
      const bytes = new Uint8Array(HEADER_BYTES);
      const count = Number(yield* handle.read(bytes));
      return new TextDecoder().decode(bytes.subarray(0, count));
    }),
  );
  const fields = new Map<string, string>();
  for (const line of EffectString.split(/\r?\n/u)(text)) {
    if (line === '') break;
    const match = /^([a-z_]+): (.+)$/u.exec(line);
    if (match !== null && !fields.has(match[1])) fields.set(match[1], match[2]);
  }
  return {
    memoryId: fields.get('memory_id'),
    sourceAgentClient: fields.get('source_agent_client'),
    sourceSessionId: fields.get('source_session_id'),
    status: fields.get('status'),
    topic: fields.get('topic'),
  };
});

const decodeIdentityCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

/**
 * List the memory identity of each workflow record by its file name. A small cache file keeps the answer, so a call
 * reads only the headers of records that are new since the last one. A lost or damaged cache is built again.
 */
export const readWorkflowRecordIdentities = Effect.fn('memory.readWorkflowRecordIdentities')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = EffectArray.filter(
    yield* fs.readDirectory(root, {recursive: true}).pipe(Effect.orElseSucceed((): string[] => [])),
    EffectString.endsWith('.md'),
  );
  const cacheFile = path.join(root, IDENTITY_CACHE_FILE);
  const cached = new Map(
    EffectRecord.toEntries(
      yield* fs.readFileString(cacheFile).pipe(
        Effect.flatMap(decodeIdentityCache),
        Effect.orElseSucceed((): Record<string, string> => ({})),
      ),
    ),
  );
  const added = yield* Effect.forEach(
    EffectArray.filter(names, name => !cached.has(name)),
    name =>
      readMemoryFileHeader(path.join(root, name)).pipe(
        Effect.map(({memoryId}) => (memoryId === undefined ? [] : [[name, memoryId] as const])),
        Effect.orElseSucceed(() => []),
      ),
    {concurrency: 32},
  );
  const identities = new Map([
    ...EffectArray.flatMap(names, name => {
      const memoryId = cached.get(name);
      return memoryId === undefined ? [] : [[name, memoryId] as const];
    }),
    ...EffectArray.flatten(added),
  ]);
  if (EffectArray.flatten(added).length > 0)
    yield* Effect.scoped(
      Effect.gen(function* () {
        const temporary = yield* fs.makeTempFileScoped({directory: root, prefix: IDENTITY_CACHE_FILE});
        yield* fs.writeFileString(temporary, JSON.stringify(EffectRecord.fromEntries(identities)), {mode: 0o600});
        yield* replaceFileWithReaders(temporary, cacheFile);
      }),
    ).pipe(Effect.ignore);
  return identities;
});

/**
 * Find workflow records by memory identity, for an identity that the recall index does not know. The header of each
 * match is read again, and a caller verifies the complete live bytes after it.
 */
export const findWorkflowRecordIdentities = Effect.fn('memory.findWorkflowRecordIdentities')(function* (
  config: WorkflowRecordRuntime,
  memoryIds: readonly string[],
  allowedUriScopes: readonly string[],
) {
  const path = yield* Path.Path;
  const userSegment = uriSegment(config.user);
  const root = threadnoteStorageLayout(
    path,
    config.agentContextHome,
    config.account,
    userSegment,
  ).userWorkflowRecordsRoot;
  const wanted = new Set(memoryIds);
  const matches = EffectArray.filter([...(yield* readWorkflowRecordIdentities(root))], ([, memoryId]) =>
    wanted.has(memoryId),
  );
  const candidates = yield* Effect.forEach(matches, ([name, memoryId]) =>
    Effect.gen(function* () {
      const header = yield* readMemoryFileHeader(path.join(root, name)).pipe(Effect.option);
      if (Option.isNone(header) || header.value.memoryId !== memoryId) return Option.none();
      const uri = canonicalResourceUri('user', [
        userSegment,
        'memories',
        ...EffectArray.map(EffectString.split(path.sep)(name), EffectString.normalize('NFC')),
      ]);
      return EffectArray.some(allowedUriScopes, scope => resourceIdIsWithin(uri, scope))
        ? Option.some({memoryId, status: header.value.status, uri})
        : Option.none();
    }),
  );
  return EffectArray.getSomes(candidates);
});
