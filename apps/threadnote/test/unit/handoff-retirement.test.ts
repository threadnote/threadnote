import {sha256HexSync} from '@threadnote/platform/sha256';
import {expect, it} from '@effect/vitest';
import {
  Array as EffectArray,
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Path,
  Record as EffectRecord,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {formatMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {runCommandEffect} from '@threadnote/platform/command';
import {ResourceStore} from '@threadnote/store/resource-store';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  hasHandoffBacklog,
  planHandoffRetirement,
  handoffBranchMetadata,
  retireProjectHandoffs,
  runRetireHandoffs,
} from '@threadnote/threadnote/memory/handoff_retirement';
import {readMemoryRecordsByUri} from '@threadnote/threadnote/memory/commands';
import {runRead} from '@threadnote/threadnote/memory/index';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {provideTestLayer} from '../helpers/effect-layer.js';

const ACTIVE = 'threadnote://user/tester/memories/handoffs/active/demo';
const DAY = 86_400_000;

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-handoff-retirement-'});
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: path.join(home, 'seed-manifest.yaml'),
    user: 'tester',
  };
  const store = yield* ResourceStore;
  const cwd = path.join(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-handoff-repository-'}), 'demo');
  yield* fs.makeDirectory(cwd);
  const now = yield* Clock.currentTimeMillis;
  const at = (ageDays: number) => DateTime.formatIso(DateTime.makeUnsafe(now - ageDays * DAY));
  const git = (...args: readonly string[]) =>
    runCommandEffect('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], {cwd}).pipe(
      Effect.map(result => EffectString.trim(result.stdout)),
    );
  yield* git('init', '-q', '-b', 'main');
  yield* git('commit', '-q', '--allow-empty', '-m', 'start');
  const save = (topic: string, ageDays: number, metadata: Partial<MemoryMetadata> = {}) =>
    store.write(
      {account: 'local', home, user: 'tester'},
      `${ACTIVE}/${topic}.md`,
      formatMemoryDocument(
        'MEMORY',
        {
          kind: 'handoff',
          project: 'demo',
          sourceAgentClient: 'codex',
          status: 'active',
          timestamp: at(ageDays),
          topic,
          memoryId: `tn_${EffectString.slice(0, 32)(sha256HexSync(topic))}`,
          ...metadata,
        },
        `Work on ${topic}.`,
      ),
      {mode: 'create'},
    );
  const reasons = planHandoffRetirement(config, {cwd}).pipe(
    Effect.map(plan =>
      EffectRecord.fromEntries(EffectArray.map(plan, item => [item.record.metadata.topic ?? '', item.reason] as const)),
    ),
  );
  return {at, config, cwd, git, reasons, save};
});

it.effect('keeps open work and retires replaced, finished and idle handoffs', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.git('branch', 'merged');
    yield* f.git('branch', 'base-only');
    yield* f.git('commit', '-q', '--allow-empty', '-m', 'main moves on');
    yield* f.git('worktree', 'add', '-q', `${f.cwd}-worktree`, 'base-only');
    yield* f.git('switch', '-q', '-c', 'open');
    yield* f.git('commit', '-q', '--allow-empty', '-m', 'open work');
    yield* f.git('switch', '-q', 'main');
    const {sourceRepository} = yield* handoffBranchMetadata(f.cwd);
    expect(yield* handoffBranchMetadata(`${f.cwd}-worktree`)).toEqual({sourceBranch: 'base-only', sourceRepository});
    const on = (sourceBranch: string) => ({sourceBranch, sourceRepository});

    yield* f.save('open-old', 3, on('open'));
    yield* f.save('open-same-day', 0.5, on('open'));
    yield* f.save('open-new', 0.1, on('open'));
    yield* f.save('merged', 8, on('merged'));
    // Work that is not committed keeps a branch in the default branch, but the branch is checked out.
    yield* f.save('uncommitted', 8, on('base-only'));
    yield* f.save('gone', 8, on('deleted'));
    yield* f.save('gone-recent', 1, on('deleted-today'));
    yield* f.save('gone-in-other-clone', 8, {sourceBranch: 'deleted', sourceRepository: '0123456789abcdef'});
    // The default branch is not a task, so its handoffs do not replace each other.
    yield* f.save('main-a', 3, on('main'));
    yield* f.save('main-b', 2, on('main'));
    yield* f.save('idle', 31);
    yield* f.save('review-later', 90, {reviewAfter: f.at(-1)});
    yield* f.save('run-record', 90, {
      sourceAgentClient: 'threadnote',
      sourceSessionId: 'native-v1-run',
      topic: 'workflow-demo-architecture',
    });
    yield* f.save('linked-by-linked', 90);
    yield* f.save('linked', 90, {
      relations: [{type: 'depends_on', uri: `${ACTIVE}/linked-by-linked.md`}],
    });
    yield* f.save('linking', 0, {
      relations: [{type: 'depends_on', uri: `${ACTIVE}/linked.md`}],
    });

    expect(yield* f.reasons).toEqual({
      'open-old': 'newer-for-branch',
      merged: 'branch-merged',
      gone: 'branch-gone',
      idle: 'idle',
    });
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('a dry run changes nothing, and an archived handoff stays readable at its old address', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const uri = `${ACTIVE}/idle.md`;
    yield* f.save('idle', 31);
    const preview = yield* captureConsole(runRetireHandoffs(f.config, {apply: false, cwd: f.cwd}));
    expect(preview.output).toContain('Would archive 1');
    expect(yield* readMemoryRecordsByUri(f.config, [uri])).toHaveLength(1);

    yield* captureConsole(runRetireHandoffs(f.config, {apply: true, cwd: f.cwd}));
    expect(yield* readMemoryRecordsByUri(f.config, [uri])).toEqual([]);
    expect((yield* captureConsole(runRead(f.config, uri, {}))).output).toContain('Work on idle.');
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect(
  'a save archives a few old handoffs, but not the one that it replaces, and leaves a large backlog for the command',
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const afterSave = retireProjectHandoffs(f.config, {
        cwd: f.cwd,
        project: 'demo',
        replacedUri: `${ACTIVE}/replaced.md`,
      });
      yield* f.save('old', 31);
      yield* f.save('replaced', 31);
      yield* afterSave;
      expect(yield* f.reasons).toEqual({replaced: 'idle'});

      yield* Effect.forEach(EffectArray.range(1, 26), index => f.save(`old-${index}`, 31), {discard: true});
      yield* afterSave;
      expect(EffectRecord.keys(yield* f.reasons)).toHaveLength(27);
      expect(yield* hasHandoffBacklog(f.config)).toBe(true);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);
