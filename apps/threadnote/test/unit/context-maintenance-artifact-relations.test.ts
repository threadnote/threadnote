import {Array as EffectArray} from 'effect';
import {pipe as EffectArrayPipe} from 'effect';
import {setContextMaintenancePaused} from '../../src/memory/context/maintenance.js';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {collectContextHealth} from '@threadnote/threadnote/memory/context/health_commands';
import {
  maintenanceRecordNeedsRecheck,
  maintenanceStaleOwnerWorkFirst,
  migrateMaintenanceCases,
  readContextMaintenanceStatus,
  readState,
  resolveMaintenanceRelationPolicy,
  runContextMaintenance,
  safeRelationRemoval,
  updateMaintenanceCase,
  writeState,
} from '@threadnote/threadnote/memory/context/maintenance';
import {
  canonicalMemoryDocumentContent,
  formatMemoryDocument,
  parseMemoryDocument,
  type MemoryRelation,
} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {fcEffectProp} from '@threadnote/testing/fast-check-property';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {provideTestLayer} from '../helpers/effect-layer.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const ROOT = 'threadnote://user/tester/memories/';
const ARTIFACT = `${ROOT}agent-artifacts/skills/claude/review-pr/SKILL.md`;
const NOW = '2026-10-05T08:00:00.000Z';

function source(shared: boolean, relations: readonly MemoryRelation[]) {
  const uri = `${ROOT}${shared ? 'shared/default/' : ''}durable/projects/threadnote/source.md`;
  return parseMemoryDocument(
    uri,
    formatMemoryDocument(
      'MEMORY',
      {
        kind: 'durable',
        status: 'active',
        schemaVersion: 2,
        memoryId: 'tn_source',
        project: 'threadnote',
        sourceAgentClient: 'codex',
        topic: 'source',
        timestamp: NOW,
        relations,
      },
      'Synthetic context.',
    ),
  )!;
}

function fixture(shared: boolean, relations: readonly MemoryRelation[]) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({prefix: 'artifact-relation-maintenance-'});
    const root = path.join(home, 'data', 'local', 'user', 'tester', 'memories');
    const record = source(shared, relations);
    const file = path.join(root, Effect2.pipe(record.uri, EffectString.slice(ROOT.length)));
    yield* fs.makeDirectory(path.dirname(file), {recursive: true});
    yield* fs.writeFileString(file, record.content);
    const config: RuntimeConfig = {
      account: 'local',
      user: 'tester',
      agentId: 'threadnote',
      agentContextHome: home,
      manifestPath: path.join(home, 'threadnote.json'),
    };
    yield* setContextMaintenancePaused(config, false);
    return {fs, path, home, root, file, record, config};
  });
}

function decision(record: ReturnType<typeof source>, family: string, slot: string) {
  return {
    ...updateMaintenanceCase(
      undefined,
      {
        project: 'threadnote',
        memoryId: 'tn_source',
        family,
        slot,
        disposition: 'needs-decision',
        reason:
          family === 'relation' ? 'relation-target-unresolved' : 'shared-canonical-relations-require-owner-review',
        evidenceRevision: 'legacy-revision',
      },
      NOW,
    ),
    subjectContentHashes: [{uri: record.uri, hash: sha256HexSync(canonicalMemoryDocumentContent(record.content))}],
  };
}

describe('artifact relation maintenance', () => {
  fcEffectProp(
    effectIt,
    'artifact domains preserve bytes and links without memory-repair decisions',
    {
      shared: fc.boolean(),
      sharedArtifact: fc.boolean(),
      present: fc.boolean(),
      body: fc.string({maxLength: 64}),
      type: fc.constantFrom('depends_on', 'references', 'related_to', 'supersedes', 'evidence_for'),
    },
    ({shared, sharedArtifact, present, body, type}) =>
      Effect.gen(function* () {
        const uri = sharedArtifact
          ? Effect2.pipe(ARTIFACT, EffectString.replace('/memories/', '/memories/shared/default/'))
          : ARTIFACT;
        const relation = {type, uri};
        const f = yield* fixture(shared, [relation]);
        const artifact = f.path.join(f.root, Effect2.pipe(uri, EffectString.slice(ROOT.length)));
        const content = `---\nname: synthetic-tool\n---\n${body}`;
        if (present) {
          yield* f.fs.makeDirectory(f.path.dirname(artifact), {recursive: true});
          yield* f.fs.writeFileString(artifact, content);
        }
        expect(resolveMaintenanceRelationPolicy(f.record, relation, [f.record]).state).toBe('unknown');
        expect(safeRelationRemoval(f.record, [f.record])).toEqual([]);
        const health = yield* collectContextHealth(f.config, 'threadnote', [f.record], f.home);
        expect(
          EffectArray.filter(
            health.findings,
            (item, index) =>
              index in health.findings && Effect2.pipe(item.category, EffectString.startsWith('relation-target-')),
          ),
        ).toEqual([]);
        const result = yield* runContextMaintenance(f.config, {cwd: f.home});
        expect(result.error).toBeUndefined();
        expect(result.preparation).toMatchObject({complete: true, admittedRecords: 1});
        expect(
          EffectArrayPipe(result.cases, __effectArrayValues =>
            EffectArray.filter(
              __effectArrayValues,
              (item, __effectArrayIndex) =>
                __effectArrayIndex in __effectArrayValues &&
                ['relation', 'shared-owner-proposal'].includes(item.family),
            ),
          ),
        ).toEqual([]);
        expect(result.receipts).toEqual([]);
        expect(yield* f.fs.readFileString(f.file)).toBe(f.record.content);
        if (present) expect(yield* f.fs.readFileString(artifact)).toBe(content);
        else expect(yield* f.fs.exists(artifact)).toBe(false);
      }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
    {fastCheck: {numRuns: 12, seed: 74651}},
  );

  for (const shared of [false, true]) {
    effectIt.effect(
      `cleans stored artifact decisions with a current ${shared ? 'shared' : 'personal'} checkpoint`,
      () =>
        Effect.gen(function* () {
          const f = yield* fixture(shared, [{type: 'depends_on', uri: ARTIFACT}]);
          const artifact = f.path.join(f.root, Effect2.pipe(ARTIFACT, EffectString.slice(ROOT.length)));
          yield* f.fs.makeDirectory(f.path.dirname(artifact), {recursive: true});
          yield* f.fs.writeFileString(artifact, '---\nname: synthetic-tool\n---\nSynthetic bundle.');
          yield* runContextMaintenance(f.config, {cwd: f.home});
          const stateFile = f.path.join(f.home, 'context-maintenance', 'state-v2.json');
          const state = JSON.parse(yield* f.fs.readFileString(stateFile));
          expect(EffectRecord.keys(state.checkpoints)).toHaveLength(1);
          expect(state.workSchedule.nextPhase).toBe('semantic');
          const checkpoints = structuredClone(state.checkpoints);
          state.cases = [
            decision(f.record, 'relation', ARTIFACT),
            ...(shared ? [decision(f.record, 'shared-owner-proposal', 'relations')] : []),
          ];
          state.state = 'needs-decision';
          yield* f.fs.writeFileString(stateFile, JSON.stringify(state));
          const resumed = yield* runContextMaintenance(f.config, {cwd: f.home});
          expect(
            EffectArrayPipe(resumed.cases, __effectArrayValues =>
              EffectArray.filter(
                __effectArrayValues,
                (item, __effectArrayIndex) =>
                  __effectArrayIndex in __effectArrayValues &&
                  ['relation', 'shared-owner-proposal'].includes(item.family),
              ),
            ),
          ).toEqual([]);
          expect(resumed.receipts).toEqual([]);
          expect((yield* readContextMaintenanceStatus(f.config)).cases).toEqual([]);
          expect(JSON.parse(yield* f.fs.readFileString(stateFile)).checkpoints).toEqual(checkpoints);
          expect(yield* f.fs.readFileString(f.file)).toBe(f.record.content);
          expect(yield* f.fs.readFileString(artifact)).toBe('---\nname: synthetic-tool\n---\nSynthetic bundle.');
        }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
    );
  }

  effectIt.effect('opens an owner proposal for a broken shared link only when the user cannot write the team', () =>
    Effect.gen(function* () {
      const f = yield* fixture(true, [{type: 'references', uri: 'threadnote://memory/tn_missing'}]);
      const teamsFile = f.path.join(f.home, 'share', 'teams.json');
      yield* f.fs.makeDirectory(f.path.dirname(teamsFile), {recursive: true});
      // Other maintenance phases share the ticks, so a record check can take a few ticks after an access change.
      const settle = (access: 'read-only' | 'read-write' | undefined, expected: readonly string[]) =>
        Effect.gen(function* () {
          if (access === undefined) yield* f.fs.remove(teamsFile, {force: true});
          else
            yield* f.fs.writeFileString(
              teamsFile,
              JSON.stringify({version: 1, teams: {default: {remote: 'https://example.invalid/team.git', access}}}),
            );
          let families: readonly string[] = [];
          for (let tick = 0; tick < 4 && JSON.stringify(families) !== JSON.stringify(expected); tick++) {
            const result = yield* runContextMaintenance(f.config, {cwd: f.home});
            families = EffectArray.map(
              EffectArray.filter(result.cases, item => item.disposition === 'needs-decision'),
              item => item.family,
            ).sort();
          }
          return families;
        });
      const owner = ['relation', 'shared-owner-proposal'];
      expect(yield* settle('read-write', ['relation'])).toEqual(['relation']);
      expect(yield* settle('read-only', owner)).toEqual(owner);
      expect(yield* settle('read-write', ['relation'])).toEqual(['relation']);
      expect(yield* settle(undefined, owner)).toEqual(owner);
      expect(yield* f.fs.readFileString(f.file)).toBe(f.record.content);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it('rechecks a shared record only for an owner case of its own project that does not match team access', () => {
    const record = source(true, [{type: 'references', uri: 'threadnote://memory/tn_missing'}]);
    const owner = decision(record, 'shared-owner-proposal', 'relations');
    const otherProject = {...owner, project: 'other'};
    const writable = () => false;
    const readOnly = () => true;
    expect(maintenanceRecordNeedsRecheck(record, [owner], [record], writable)).toBe(true);
    expect(maintenanceRecordNeedsRecheck(record, [otherProject], [record], writable)).toBe(false);
    expect(maintenanceRecordNeedsRecheck(record, [owner], [record], readOnly)).toBe(false);
    expect(maintenanceRecordNeedsRecheck(record, [], [record], readOnly)).toBe(true);
    expect(maintenanceRecordNeedsRecheck(record, [], [record], readOnly, false)).toBe(false);
  });

  it('checks records with an owner case that a team writer does not need before other work', () => {
    const record = source(true, [{type: 'references', uri: 'threadnote://memory/tn_missing'}]);
    const task = {record, project: 'threadnote', chunk: 0};
    const other = {...task, record: {...record, metadata: {...record.metadata, memoryId: 'tn_other'}}};
    const tasks = [other, {...task, chunk: 1}, task];
    const owner = decision(record, 'shared-owner-proposal', 'relations');
    const writable = () => false;
    expect(maintenanceStaleOwnerWorkFirst(tasks, [owner], writable)).toEqual([task]);
    expect(maintenanceStaleOwnerWorkFirst(tasks, [owner], () => true)).toEqual(tasks);
    expect(maintenanceStaleOwnerWorkFirst(tasks, [{...owner, disposition: 'resolved'}], writable)).toEqual(tasks);
    expect(maintenanceStaleOwnerWorkFirst(tasks, [{...owner, project: 'other'}], writable)).toEqual(tasks);
  });

  effectIt.effect('checks a stored owner case of a writable team in the next records pass', () =>
    Effect.gen(function* () {
      const f = yield* fixture(true, [{type: 'references', uri: 'threadnote://memory/tn_missing'}]);
      const teamsFile = f.path.join(f.home, 'share', 'teams.json');
      yield* f.fs.makeDirectory(f.path.dirname(teamsFile), {recursive: true});
      yield* f.fs.writeFileString(
        teamsFile,
        JSON.stringify({version: 1, teams: {default: {remote: 'https://example.invalid/team.git'}}}),
      );
      // These unchecked memories come before the source memory in walk order.
      for (let index = 0; index < 12; index++) {
        const memoryId = `tn_a${index}`;
        const uri = `${ROOT}durable/projects/threadnote/${memoryId}.md`;
        const file = f.path.join(f.root, Effect2.pipe(uri, EffectString.slice(ROOT.length)));
        yield* f.fs.makeDirectory(f.path.dirname(file), {recursive: true});
        yield* f.fs.writeFileString(
          file,
          formatMemoryDocument('MEMORY', {...f.record.metadata, memoryId, topic: memoryId, relations: []}, memoryId),
        );
      }
      const state = yield* readState(f.config);
      const owner = decision(f.record, 'shared-owner-proposal', 'relations');
      yield* writeState(f.config, {...state, cases: [owner]});
      const result = yield* runContextMaintenance(f.config, {cwd: f.home});
      expect(EffectArray.map(result.cases, item => [item.family, item.disposition])).toContainEqual([
        'relation',
        'needs-decision',
      ]);
      expect(EffectRecord.keys((yield* readState(f.config)).checkpoints)).toEqual(['tn_source:0']);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('closes a stale owner case and waits for link evidence when another project is not readable', () =>
    Effect.gen(function* () {
      const f = yield* fixture(true, [{type: 'references', uri: 'threadnote://memory/tn_missing'}]);
      const teamsFile = f.path.join(f.home, 'share', 'teams.json');
      const unreadable = f.path.join(f.root, 'durable', 'projects', 'other', 'unreadable.md');
      for (const [file, content] of [
        [teamsFile, JSON.stringify({version: 1, teams: {default: {remote: 'https://example.invalid/team.git'}}})],
        [unreadable, 'Not a memory document.'],
      ]) {
        yield* f.fs.makeDirectory(f.path.dirname(file), {recursive: true});
        yield* f.fs.writeFileString(file, content);
      }
      const owner = decision(f.record, 'shared-owner-proposal', 'relations');
      yield* writeState(f.config, {...(yield* readState(f.config)), cases: [owner]});
      const result = yield* runContextMaintenance(f.config, {cwd: f.home, project: 'threadnote'});
      expect(result.error).toBeUndefined();
      const cases = (yield* readState(f.config)).cases;
      expect(EffectArray.map(cases, item => [item.family, item.disposition])).toEqual([
        ['relation', 'waiting-evidence'],
        ['shared-owner-proposal', 'resolved'],
      ]);
      // Without write access, incomplete evidence does not open an owner case either.
      yield* f.fs.remove(teamsFile);
      yield* writeState(f.config, {
        ...(yield* readState(f.config)),
        cases: [],
        checkpoints: {},
        workSchedule: undefined,
      });
      yield* runContextMaintenance(f.config, {cwd: f.home, project: 'threadnote'});
      expect(EffectArray.map((yield* readState(f.config)).cases, item => item.family)).toEqual(['relation']);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it('migrates artifact cases idempotently and preserves genuine unknown-memory decisions', () => {
    fc.assert(
      fc.property(fc.constantFrom('', 'depends_on:', 'references:'), prefix => {
        const record = source(true, [{type: 'depends_on', uri: ARTIFACT}]);
        const artifact = decision(record, 'relation', `${prefix}${ARTIFACT}`);
        const unknown = decision(record, 'relation', 'threadnote://memory/tn_unavailable');
        const owner = decision(record, 'shared-owner-proposal', 'relations');
        const migrated = migrateMaintenanceCases([artifact, unknown, owner], [record], undefined, true);
        expect(migrated).toEqual([unknown]);
        expect(migrateMaintenanceCases(migrated, [record])).toEqual(migrated);
        const mixed = source(true, [
          {type: 'depends_on', uri: ARTIFACT},
          {type: 'depends_on', uri: unknown.slot},
        ]);
        const mixedOwner = decision(mixed, 'shared-owner-proposal', 'relations');
        expect(migrateMaintenanceCases([mixedOwner], [mixed], undefined, true)).toEqual([mixedOwner]);
        expect(migrateMaintenanceCases([owner], [mixed], undefined, true)).toEqual([owner]);
        expect(migrateMaintenanceCases([owner])).toEqual([owner]);
        // A cached subject can match its old proof while the canonical inventory is still being refreshed.
        expect(migrateMaintenanceCases([artifact, owner], [record], undefined, false)).toEqual([owner]);
        expect(migrateMaintenanceCases([{...owner, subjectContentHashes: []}], [record], undefined, true)).toEqual([
          {...owner, subjectContentHashes: []},
        ]);
        const staleOwner = {...owner, subjectContentHashes: [{uri: record.uri, hash: 'stale'}]};
        expect(migrateMaintenanceCases([staleOwner], [record], undefined, true)).toEqual([staleOwner]);
        for (const status of ['active', 'archived'] as const) {
          const target = parseMemoryDocument(
            `${ROOT}durable/projects/threadnote/target.md`,
            formatMemoryDocument(
              'MEMORY',
              {...record.metadata, memoryId: 'tn_target', status, relations: []},
              'Target.',
            ),
          )!;
          const mixedResolved = source(true, [
            {type: 'depends_on', uri: ARTIFACT},
            {type: 'references', uri: target.uri},
          ]);
          const resolvedOwner = decision(mixedResolved, 'shared-owner-proposal', 'relations');
          expect(migrateMaintenanceCases([resolvedOwner], [mixedResolved, target], undefined, true)).toEqual([]);
          expect(
            migrateMaintenanceCases([resolvedOwner], [mixedResolved, target, {...target}], undefined, true),
          ).toEqual([resolvedOwner]);
        }
      }),
      {numRuns: 12, seed: 74652},
    );
  });
});
