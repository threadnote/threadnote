import {Array as EffectArray, Effect, FileSystem, Option, Path, Record as EffectRecord, Schema} from 'effect';
import * as EffectString from 'effect/String';
import type {MemoryRecord} from './document.js';
import {memoryIdentityAlias, memoryIdFromIdentityAlias} from './identity-alias.js';
import {readLocalMemoryRecordsByUri} from './local-path.js';
import {replaceFileWithReaders} from '@threadnote/platform/file/replace';
import {threadnoteStorageLayout} from '@threadnote/store/layout';
import {canonicalResourceUri, resourceIdIsWithin} from '@threadnote/store/resource-id';
import {uriSegment} from '@threadnote/store/resource-segment';

interface WorkflowRecordMark {
  readonly kind?: string | undefined;
  readonly project?: string | undefined;
  readonly sourceAgentClient?: string | undefined;
  readonly sourceSessionId?: string | undefined;
  readonly topic?: string | undefined;
}

const NATIVE_RUN_SESSION = /^native-v1-/u;
const LEGACY_RUN_SESSION = /^[0-9a-f]{32}$/u;
const ARCHITECTURE_TOPIC = /^workflow-.+-architecture(?:-v\d+)?$/u;
const RUN_TOPIC = /^workflow-/u;
const LINEAGE_TOPIC = /^workflow-.+-lineage-v\d+$/u;

const SkillDraftIdentity = Schema.Struct({
  kind: Schema.String,
  memoryKind: Schema.String,
  project: Schema.String,
  schemaVersion: Schema.Literal(1),
});
const decodePlanDraft = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      ...SkillDraftIdentity.fields,
      kind: Schema.Literals(['current', 'phase', 'root', 'target']),
      planId: Schema.NonEmptyString,
      runId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{12}$/u)),
    }),
  ),
);
const decodeSpecDraft = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      ...SkillDraftIdentity.fields,
      featureId: Schema.NonEmptyString,
      kind: Schema.Literals(['contract', 'domain', 'root', 'workflow']),
    }),
  ),
);
const SKILL_DRAFT_TRAILER = /\n<!-- dev-(plan|spec):v1 (\{[^\n]*\}) -->$/u;

/**
 * The first dev-plan and dev-spec skills saved each draft with the client of the agent. The last line of such a draft is
 * a machine payload, and its identity must agree with the header, so a note that only quotes a draft never matches. An
 * `implemented` plan and a `verified` specification tell what was built, so they are not drafts.
 */
const isSkillDraft = (metadata: WorkflowRecordMark, text: string): boolean => {
  const [, skill, payload] = SKILL_DRAFT_TRAILER.exec(EffectString.trimEnd(text)) ?? [];
  if (payload === undefined || metadata.topic === undefined) return false;
  const sameHeader = (draft: typeof SkillDraftIdentity.Type) =>
    draft.memoryKind === metadata.kind && draft.project === metadata.project;
  const topic = metadata.topic;
  return skill === 'plan'
    ? Option.exists(
        decodePlanDraft(payload),
        draft => sameHeader(draft) && EffectString.startsWith(`${draft.planId}-${draft.runId}-`)(topic),
      )
    : Option.exists(
        decodeSpecDraft(payload),
        draft =>
          sameHeader(draft) &&
          EffectString.startsWith(`${draft.featureId}-`)(topic) &&
          /^[0-9a-f]{12}-/u.test(EffectString.slice(draft.featureId.length + 1)(topic)),
      );
};

/**
 * Tell a file that a workflow run owns from a memory that an agent or a person wrote. The mark is the client and the
 * session that the workflow writers set, so a note with a similar name never matches. A lineage record has no session;
 * it needs the client and its own topic form. A draft of the first skills has its mark at the end of `text`, which is
 * the body or the complete document.
 */
export const isWorkflowRunArtifact = (metadata: WorkflowRecordMark, text: string): boolean =>
  hasRunWriterMark(metadata) || isSkillDraft(metadata, text);

const hasRunWriterMark = (metadata: WorkflowRecordMark): boolean => {
  if (metadata.sourceAgentClient === 'threadnote-portable-plan') return true;
  if (metadata.sourceAgentClient !== 'threadnote' || metadata.topic === undefined) return false;
  if (!RUN_TOPIC.test(metadata.topic)) return false;
  return metadata.sourceSessionId === undefined
    ? LINEAGE_TOPIC.test(metadata.topic)
    : NATIVE_RUN_SESSION.test(metadata.sourceSessionId) || LEGACY_RUN_SESSION.test(metadata.sourceSessionId);
};

/** A run file that is only state. The architecture closeout tells what was built, so it stays a normal memory. */
export const isWorkflowRunRecord = (metadata: WorkflowRecordMark, text: string): boolean =>
  isWorkflowRunArtifact(metadata, text) && !(metadata.topic !== undefined && ARCHITECTURE_TOPIC.test(metadata.topic));

interface WorkflowRecordRuntime {
  readonly account: string;
  readonly agentContextHome: string;
  readonly user: string;
}

const HEADER_BYTES = 4096;
const IDENTITY_CACHE_FILE = '.identities.json';

/** Read the identity fields from the start of a memory file. The complete document is not parsed. */
const readMemoryFileHeader = Effect.fn('memory.readFileHeader')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(file, {flag: 'r'});
      const bytes = new Uint8Array(HEADER_BYTES);
      const count = Number(yield* handle.read(bytes));
      return new TextDecoder().decode(bytes.subarray(0, count));
    }),
  );
  return memoryHeaderMark(text);
});

const memoryHeaderMark = (text: string) => {
  const fields = new Map<string, string>();
  for (const line of EffectString.split(/\r?\n/u)(text)) {
    if (line === '') break;
    const match = /^([a-z_]+): (.+)$/u.exec(line);
    if (match !== null && !fields.has(match[1])) fields.set(match[1], match[2]);
  }
  return {
    kind: fields.get('kind'),
    memoryId: fields.get('memory_id'),
    project: fields.get('project'),
    sourceAgentClient: fields.get('source_agent_client'),
    sourceSessionId: fields.get('source_session_id'),
    status: fields.get('status'),
    topic: fields.get('topic'),
  };
};

/** Read a complete memory file, because the mark of a draft is in its last line. */
export const isWorkflowRunRecordFile = Effect.fn('memory.isWorkflowRunRecordFile')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(file);
  return isWorkflowRunRecord(memoryHeaderMark(text), text);
});

const IdentityCache = Schema.Record(
  Schema.String,
  Schema.Struct({
    memoryId: Schema.optionalKey(Schema.String),
    modified: Schema.Finite,
    size: Schema.Finite,
    status: Schema.optionalKey(Schema.String),
  }),
);
type IdentityCache = typeof IdentityCache.Type;
const decodeIdentityCache = Schema.decodeUnknownEffect(Schema.fromJsonString(IdentityCache));

/**
 * List the identity of each workflow record by its file name. A small cache file keeps the headers, and an entry counts
 * only while the size and the time of its file are the same. A lost or damaged cache is built again.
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
        Effect.orElseSucceed((): IdentityCache => ({})),
      ),
    ),
  );
  let changed = cached.size !== names.length;
  const entries = yield* Effect.forEach(
    names,
    name =>
      Effect.gen(function* () {
        const file = path.join(root, name);
        const info = yield* fs.stat(file);
        const size = Number(info.size);
        const modified = Option.match(info.mtime, {onNone: () => 0, onSome: time => time.getTime()});
        const known = cached.get(name);
        if (known !== undefined && known.size === size && known.modified === modified) return [[name, known] as const];
        changed = true;
        const {memoryId, status} = yield* readMemoryFileHeader(file);
        return [
          [
            name,
            {
              modified,
              size,
              ...(memoryId === undefined ? {} : {memoryId}),
              ...(status === undefined ? {} : {status}),
            },
          ] as const,
        ];
      }).pipe(Effect.orElseSucceed(() => [])),
    {concurrency: 32},
  ).pipe(Effect.map(EffectArray.flatten));
  if (changed)
    yield* Effect.scoped(
      Effect.gen(function* () {
        const temporary = yield* fs.makeTempFileScoped({directory: root, prefix: IDENTITY_CACHE_FILE});
        yield* fs.writeFileString(temporary, JSON.stringify(EffectRecord.fromEntries(entries)), {mode: 0o600});
        yield* replaceFileWithReaders(temporary, cacheFile);
      }),
    ).pipe(Effect.ignore);
  return entries;
});

/**
 * Find workflow records by memory identity, for an identity that the recall index does not know. A caller verifies the
 * complete live bytes after it.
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
  return EffectArray.flatMap(yield* readWorkflowRecordIdentities(root), ([name, {memoryId, status}]) => {
    if (memoryId === undefined || !wanted.has(memoryId)) return [];
    const uri = canonicalResourceUri('user', [
      userSegment,
      'memories',
      ...EffectArray.map(EffectString.split(path.sep)(name), EffectString.normalize('NFC')),
    ]);
    return EffectArray.some(allowedUriScopes, scope => resourceIdIsWithin(uri, scope)) ? [{memoryId, status, uri}] : [];
  });
});

/**
 * Add the workflow records that the memories in `sources` link to. A corpus holds memories only, so without this a
 * health check would report a good link to a record as a missing target.
 */
export const withLinkedWorkflowRecords = Effect.fn('memory.withLinkedWorkflowRecords')(function* (
  config: WorkflowRecordRuntime,
  corpus: readonly MemoryRecord[],
  sources: readonly {readonly metadata: Pick<MemoryRecord['metadata'], 'relations'>}[],
) {
  const known = new Set(
    EffectArray.flatMap(corpus, record => [record.uri, record.metadata.archivedFrom, record.metadata.memoryId]),
  );
  const targets = EffectArray.dedupe(
    EffectArray.flatMap(sources, source => EffectArray.map(source.metadata.relations ?? [], relation => relation.uri)),
  );
  const unknownIds: string[] = [];
  const unknownUris: string[] = [];
  for (const uri of targets) {
    const memoryId = memoryIdFromIdentityAlias(uri);
    if (known.has(memoryId ?? uri)) continue;
    if (memoryId === undefined) unknownUris.push(uri);
    else unknownIds.push(memoryId);
  }
  if (unknownIds.length === 0 && unknownUris.length === 0) return corpus;
  const scope = `threadnote://user/${uriSegment(config.user)}/memories`;
  const found = unknownIds.length === 0 ? [] : yield* findWorkflowRecordIdentities(config, unknownIds, [scope]);
  const records = yield* readLocalMemoryRecordsByUri(
    config,
    EffectArray.dedupe([...unknownUris, ...EffectArray.map(found, record => record.uri)]),
  );
  return [...corpus, ...records];
});

/** Both address forms of the workflow records that active summaries link to and that `known` does not hold. */
export const linkedWorkflowRecordUris = Effect.fn('memory.linkedWorkflowRecordUris')(function* (
  config: WorkflowRecordRuntime,
  summaries: readonly {readonly relations?: MemoryRecord['metadata']['relations']; readonly status: string}[],
  known: ReadonlyMap<string, unknown>,
) {
  const sources = EffectArray.flatMap(summaries, ({relations, status}) =>
    status === 'active' && relations !== undefined
      ? [
          {
            metadata: {
              relations: EffectArray.filter(
                relations,
                relation => !known.has(memoryIdFromIdentityAlias(relation.uri) ?? relation.uri),
              ),
            },
          },
        ]
      : [],
  );
  const records = yield* withLinkedWorkflowRecords(config, [], sources);
  return new Set(
    EffectArray.flatMap(records, record =>
      record.metadata.memoryId === undefined
        ? [record.uri]
        : [record.uri, memoryIdentityAlias(record.metadata.memoryId)],
    ),
  );
});
