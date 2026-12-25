import {readRelationCorpus} from '@threadnote/threadnote/memory/maintenance/records';
import {
  resolveAuthoredReplacementTarget,
  resolveLocalMemoryReplacementTarget,
} from '@threadnote/threadnote/memory/replacement_target';
import {expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, Record as EffectRecord, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {formatMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {resolveMemoryIdentityAliases} from '@threadnote/recall/memory/identity';
import {loadRecallIndex, recallIndexStatus} from '@threadnote/recall/index';
import {ResourceStore} from '@threadnote/store/resource-store';
import {writeDurableMemory} from '@threadnote/threadnote/mcp/server/memory';
import {
  findWorkflowRecordIdentities,
  linkedWorkflowRecordUris,
  withLinkedWorkflowRecords,
} from '@threadnote/memory/workflow-record';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {
  hasUnmigratedWorkflowRecords,
  migrateWorkflowRecords,
  returnWorkflowRecords,
  runMigrateWorkflowRecords,
} from '@threadnote/threadnote/migration/workflow_records';
import {provideTestLayer} from '../helpers/effect-layer.js';

const MEMORIES = 'threadnote://user/tester/memories';
const RUN = `native-v1-task-${EffectString.repeat(48)('a')}`;
const id = (digit: string) => `tn_${EffectString.repeat(20)(digit)}`;

const document = (
  metadata: Partial<MemoryMetadata> & {readonly topic: string; readonly memoryId: string},
  body = `Body of ${metadata.topic}`,
) =>
  formatMemoryDocument(
    'MEMORY',
    {
      kind: 'durable',
      status: 'active',
      project: 'demo',
      sourceAgentClient: 'threadnote',
      timestamp: '2026-01-01T00:00:00.000Z',
      ...metadata,
    },
    body,
  );

/** The last line that the first dev-plan and dev-spec skills gave each draft. */
const draft = (skill: 'plan' | 'spec', kind: string, memoryKind: 'durable' | 'handoff') =>
  `# Draft\n\nText of the draft.\n\n<!-- dev-${skill}:v1 ${JSON.stringify({
    ...(skill === 'plan'
      ? {planId: 'demo-export', runId: '0123456789ab'}
      : {data: {runId: '0123456789ab'}, featureId: 'demo-export'}),
    kind,
    memoryKind,
    project: 'demo',
    schemaVersion: 1,
  })} -->`;

const records = {
  'durable/projects/demo/workflow-demo-source.md': document({
    memoryId: id('1'),
    sourceSessionId: RUN,
    topic: 'workflow-demo-source',
  }),
  'durable/archived/demo/workflow-old-index.md': document({
    memoryId: id('2'),
    sourceSessionId: EffectString.repeat(32)('b'),
    status: 'archived',
    topic: 'workflow-old-index',
  }),
  'durable/projects/demo/workflow-demo-lineage-v1.md': document({
    memoryId: id('3'),
    topic: 'workflow-demo-lineage-v1',
  }),
  'handoffs/active/demo/workflow-demo-state.md': document({
    kind: 'handoff',
    memoryId: id('4'),
    sourceSessionId: RUN,
    topic: 'workflow-demo-state',
  }),
  // The first skills saved drafts with the client of the agent and no session.
  'handoffs/active/demo/demo-export-0123456789ab-phase-write-00aa.md': document(
    {
      kind: 'handoff',
      memoryId: id('c'),
      sourceAgentClient: 'codex',
      topic: 'demo-export-0123456789ab-phase-write-00aa',
    },
    draft('plan', 'phase', 'handoff'),
  ),
  'handoffs/active/demo/demo-export-0123456789ab-root-00bb.md': document(
    {kind: 'handoff', memoryId: id('d'), sourceAgentClient: 'codex', topic: 'demo-export-0123456789ab-root-00bb'},
    draft('spec', 'root', 'handoff'),
  ),
};
const notes = {
  'durable/projects/demo/demo-export-0123456789ab-implemented-architecture.md': document(
    {memoryId: id('e'), sourceAgentClient: 'codex', topic: 'demo-export-0123456789ab-implemented-architecture'},
    draft('plan', 'implemented', 'durable'),
  ),
  // A draft with text after its last line, and notes of another memory kind or topic that end with a copied line.
  'handoffs/active/demo/demo-export-0123456789ab-phase-review.md': document(
    {kind: 'handoff', memoryId: id('f'), sourceAgentClient: 'codex', topic: 'demo-export-0123456789ab-phase-review'},
    `${draft('plan', 'phase', 'handoff')}\n\nI checked this phase.`,
  ),
  'durable/projects/demo/demo-export-0123456789ab-lessons.md': document(
    {memoryId: id('b'), sourceAgentClient: 'codex', topic: 'demo-export-0123456789ab-lessons'},
    draft('plan', 'phase', 'handoff'),
  ),
  'handoffs/active/demo/export-findings.md': document(
    {kind: 'handoff', memoryId: id('0'), sourceAgentClient: 'codex', topic: 'export-findings'},
    draft('plan', 'phase', 'handoff'),
  ),
  // The closeout that tells what a run built stays a memory.
  'durable/projects/demo/workflow-demo-architecture.md': document({
    memoryId: id('8'),
    sourceSessionId: RUN,
    topic: 'workflow-demo-architecture',
  }),
  // An agent chose this name. The writer mark decides, not the name.
  'durable/projects/demo/workflow-release-index.md': document({
    memoryId: id('5'),
    sourceAgentClient: 'claude-code',
    topic: 'workflow-release-index',
  }),
  'handoffs/active/demo/login-fix.md': document({
    kind: 'handoff',
    memoryId: id('6'),
    sourceAgentClient: 'codex',
    topic: 'login-fix',
  }),
  // A team folder is a Git checkout, so its files stay.
  'shared/team/durable/projects/demo/workflow-shared-source.md': document({
    memoryId: id('7'),
    sourceSessionId: RUN,
    topic: 'workflow-shared-source',
  }),
};

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-workflow-records-'});
  const user = path.join(home, 'data', 'local', 'user', 'tester');
  const put = (root: string, name: string, content: string) =>
    Effect.gen(function* () {
      const file = path.join(user, root, name);
      yield* fs.makeDirectory(path.dirname(file), {recursive: true});
      yield* fs.writeFileString(file, content);
    });
  for (const [name, content] of EffectRecord.toEntries({...records, ...notes})) yield* put('memories', name, content);
  const snapshot = (root: string) =>
    Effect.gen(function* () {
      const directory = path.join(user, root);
      const result: Record<string, string> = {};
      if (!(yield* fs.exists(directory))) return result;
      for (const name of (yield* fs.readDirectory(directory, {recursive: true})).sort())
        if (EffectString.endsWith('.md')(name))
          result[EffectArray.join(EffectString.split(path.sep)(name), '/')] = yield* fs.readFileString(
            path.join(directory, name),
          );
      return result;
    });
  return {
    config: {account: 'local', agentContextHome: home, user: 'tester'},
    location: {account: 'local', home, user: 'tester'},
    put,
    snapshot,
  };
});

it.effect('moves every workflow record once, keeps its address, and can move it back', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const before = yield* f.snapshot('memories');

    const preview = yield* migrateWorkflowRecords(f.config, {apply: false});
    expect(preview).toMatchObject({conflicts: 0, moved: 6});
    expect(yield* f.snapshot('memories')).toEqual(before);
    expect(yield* f.snapshot('workflow-records')).toEqual({});

    const applied = yield* migrateWorkflowRecords(f.config, {apply: true});
    expect(applied).toEqual(preview);
    expect(yield* f.snapshot('workflow-records')).toEqual(records);
    expect(yield* f.snapshot('memories')).toEqual(notes);
    expect(yield* hasUnmigratedWorkflowRecords(f.config)).toBe(false);
    expect((yield* migrateWorkflowRecords(f.config, {apply: true})).moved).toBe(0);

    const store = yield* ResourceStore;
    for (const [name, content] of EffectRecord.toEntries(records))
      expect(yield* store.read(f.location, `${MEMORIES}/${name}`)).toBe(content);

    expect((yield* migrateWorkflowRecords(f.config, {apply: true, undo: true})).moved).toBe(6);
    expect(yield* f.snapshot('memories')).toEqual(before);
    expect(yield* f.snapshot('workflow-records')).toEqual({});
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('continues after an interruption and never replaces a file that has the same address', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const fs = yield* FileSystem.FileSystem;
    let renames = 0;
    const stopped = yield* migrateWorkflowRecords(f.config, {apply: true}).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        rename: (from, to) =>
          /[\\/]workflow-records[\\/]/u.test(to) && ++renames > 2 ? Effect.interrupt : fs.rename(from, to),
      }),
      Effect.exit,
    );
    expect(stopped._tag).toBe('Failure');
    expect({...(yield* f.snapshot('memories')), ...(yield* f.snapshot('workflow-records'))}).toEqual({
      ...notes,
      ...records,
    });
    expect(EffectRecord.keys(yield* f.snapshot('workflow-records'))).toHaveLength(2);

    const remaining = 'handoffs/active/demo/workflow-demo-state.md';
    yield* f.put('workflow-records', remaining, 'an earlier copy');
    const resumed = yield* migrateWorkflowRecords(f.config, {apply: true});
    expect(resumed).toMatchObject({conflicts: 1, moved: 3});
    expect((yield* f.snapshot('workflow-records'))[remaining]).toBe('an earlier copy');
    expect((yield* f.snapshot('memories'))[remaining]).toBe(records[remaining]);
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('drops moved records from the recall index and still resolves them by identity', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const indexed = Effect.map(loadRecallIndex(f.config, {includeInactive: false, query: 'Body of'}), index =>
      EffectArray.map(index, candidate => candidate.uri),
    );
    const source = `${MEMORIES}/durable/projects/demo/workflow-demo-source.md`;
    expect(yield* indexed).toContain(source);
    yield* migrateWorkflowRecords(f.config, {apply: true});
    const after = yield* indexed;
    expect(after).not.toContain(source);
    expect(after).toContain(`${MEMORIES}/handoffs/active/demo/login-fix.md`);
    const [resolved] = yield* resolveMemoryIdentityAliases(f.config, [`threadnote://memory/${id('1')}`], [MEMORIES]);
    expect(resolved.canonicalUri).toBe(source);
    const outside = yield* resolveMemoryIdentityAliases(
      f.config,
      [`threadnote://memory/${id('1')}`],
      [`${MEMORIES}/preferences`],
    ).pipe(Effect.flip);
    expect(outside).toMatchObject({reason: 'not-found'});
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('leaves a current recall index after the command moved records in either direction', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const config = {...f.config, manifestPath: `${f.location.home}/seed-manifest.yaml`};
    yield* loadRecallIndex(config, {includeInactive: false, query: 'Body of'});
    const before = yield* recallIndexStatus(config);
    expect(before.ready).toBe(true);
    yield* captureConsole(runMigrateWorkflowRecords(config, {apply: true}));
    const moved = yield* recallIndexStatus(config);
    // One of the six records is archived, so it is not in this index.
    expect(moved).toMatchObject({documentCount: before.documentCount - 5, ready: true});
    yield* captureConsole(runMigrateWorkflowRecords(config, {apply: true, undo: true}));
    expect(yield* recallIndexStatus(config)).toMatchObject({documentCount: before.documentCount, ready: true});
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('finds a record by its memory identity, also when it is new or the cache is damaged', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* migrateWorkflowRecords(f.config, {apply: true});
    const find = (memoryId: string) =>
      findWorkflowRecordIdentities(f.config, [memoryId], [MEMORIES]).pipe(
        Effect.map(found => EffectArray.map(found, record => record.uri)),
      );
    expect(yield* find(id('1'))).toEqual([`${MEMORIES}/durable/projects/demo/workflow-demo-source.md`]);

    yield* f.put(
      'workflow-records',
      'durable/projects/demo/workflow-demo-plan.md',
      document({memoryId: id('9'), sourceSessionId: RUN, topic: 'workflow-demo-plan'}),
    );
    expect(yield* find(id('9'))).toEqual([`${MEMORIES}/durable/projects/demo/workflow-demo-plan.md`]);
    // A later run can use the same file name again.
    yield* f.put(
      'workflow-records',
      'durable/projects/demo/workflow-demo-plan.md',
      document({memoryId: id('a'), sourceSessionId: RUN, topic: 'workflow-demo-plan-again'}),
    );
    expect(yield* find(id('a'))).toHaveLength(1);
    expect(yield* find(id('9'))).toEqual([]);

    const root = path.join(f.location.home, 'data', 'local', 'user', 'tester', 'workflow-records');
    yield* fs.writeFileString(path.join(root, '.identities.json'), '{broken');
    expect(yield* find(id('1'))).toHaveLength(1);
    yield* fs.remove(path.join(root, 'durable/projects/demo/workflow-demo-source.md'));
    expect(yield* find(id('1'))).toEqual([]);
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('a memory can still link to a moved record, and health sees the link as good', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const config = {...f.config, agentId: 'tester', manifestPath: `${f.location.home}/seed-manifest.yaml`};
    yield* migrateWorkflowRecords(config, {apply: true});
    const uri = `${MEMORIES}/durable/projects/demo/workflow-demo-source.md`;
    const relations = [{type: 'references' as const, uri: `threadnote://memory/${id('1')}`}];
    const result = yield* writeDurableMemory(config, {
      bodyText: 'This note links to a plan.',
      deferRecallIndexRefresh: true,
      expectedSourceContent: [
        {
          allowedUriScopes: [MEMORIES],
          content: records['durable/projects/demo/workflow-demo-source.md'],
          memoryId: id('1'),
          uri,
        },
      ],
      metadata: {
        kind: 'durable',
        memoryId: id('c'),
        project: 'demo',
        relations,
        sourceAgentClient: 'codex',
        status: 'active',
        timestamp: '2026-01-02T00:00:00.000Z',
        topic: 'links-to-a-plan',
      },
    });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);

    // A note in the place of a record would not show in any list, so that replacement is refused.
    const replaced = yield* resolveAuthoredReplacementTarget(config, uri).pipe(Effect.flip);
    expect(replaced).toMatchObject({message: expect.stringContaining('record of a workflow run')});

    // The workflow writers still replace their own records.
    expect((yield* resolveLocalMemoryReplacementTarget(config, uri)).canonicalUri).toBe(uri);

    const corpus = yield* readRelationCorpus(config, {metadata: {relations}}, [], true);
    expect(EffectArray.map(corpus, record => record.uri)).toContain(uri);
    const linked = yield* withLinkedWorkflowRecords(config, [], [{metadata: {relations}}]);
    expect(EffectArray.map(linked, record => record.uri)).toEqual([uri]);
    const summaries = [{relations, status: 'active'}];
    expect([...(yield* linkedWorkflowRecordUris(config, summaries, new Map()))]).toEqual([uri, relations[0].uri]);
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect(
  'moves the records back before an older version starts, and stops before it moves a record with two copies',
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const before = yield* f.snapshot('memories');
      const target = {dryRun: false, version: '5.5.2'};

      const unmoved = yield* captureConsole(returnWorkflowRecords(f.config, target));
      expect(unmoved.output).toBe('');

      yield* migrateWorkflowRecords(f.config, {apply: true});
      const returned = yield* captureConsole(returnWorkflowRecords(f.config, target));
      expect(returned.output).toContain('Moved 6 workflow record(s) back');
      expect(yield* f.snapshot('memories')).toEqual(before);

      yield* migrateWorkflowRecords(f.config, {apply: true});
      const moved = yield* f.snapshot('workflow-records');
      yield* f.put('memories', 'durable/projects/demo/workflow-demo-source.md', 'another copy');
      const error = yield* returnWorkflowRecords(f.config, target).pipe(Effect.flip);
      expect(error.message).toContain('1 workflow record(s) are in both');
      expect(yield* f.snapshot('workflow-records')).toEqual(moved);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);
