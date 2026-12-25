import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Option, Path, String as EffectString} from 'effect';
import {describe, expect, vi} from 'vitest';
import {planContextBrief} from '@threadnote/context/planner';
import {formatMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import {hasLocalMemoryNotes} from '@threadnote/memory/local-path';
import {makeReadDeadline} from '@threadnote/platform/read_deadline';
import {loadRecallIndexData} from '@threadnote/recall/index';
import type {McpRecallSemanticScoresResult} from '@threadnote/recall/semantic_scores';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {TestClock} from 'effect/testing';
import {compileContextBrief} from '../../src/context_brief/index.js';
import {retrieveContextBriefMemoryEvidence} from '../../src/context_brief/memory_evidence.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const meaning = vi.hoisted(() => ({read: undefined as unknown}));
vi.mock('@threadnote/recall/semantic_scores', async importOriginal => ({
  ...(await importOriginal<typeof import('@threadnote/recall/semantic_scores')>()),
  loadMcpRecallSemanticScoresResult: () => meaning.read,
}));

const NOTES = {
  'loading-button': 'The button keeps its width while the page loads.',
  'old-button': 'The button of the checkout may change its width.',
  'provider-limits': 'The provider blocks an account after three attempts in one minute.',
  'till-log': 'Write each failure at the checkout into the book.',
  'office-plants': 'Water the plants after the checkout is closed.',
};
const TASK = 'Make the checkout button charge the card again after a failure';
const memoryIdOf = (topic: string) => `tn_ranking_${EffectString.replaceAll('-', '_')(topic)}`;
const uriOf = (topic: string) => `threadnote://user/me/memories/durable/projects/shop/${topic}.md`;

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-context-brief-ranking-'});
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: path.join(home, 'seed-manifest.yaml'),
    user: 'me',
  };
  yield* fs.writeFileString(config.manifestPath, 'version: 1\nprojects: []\n');
  const root = path.join(home, 'data/local/user/me/memories/durable/projects/shop');
  yield* fs.makeDirectory(root, {recursive: true});
  // oxlint-disable-next-line effecttsgo/prefer-effect-record -- The literal fixture record is read once.
  for (const [topic, body] of Object.entries(NOTES)) {
    const metadata = {
      memoryId: memoryIdOf(topic),
      ...(topic === 'loading-button'
        ? {relations: [{type: 'supersedes' as const, uri: memoryIdentityAlias(memoryIdOf('old-button'))}]}
        : {}),
      kind: 'durable',
      project: 'shop',
      sourceAgentClient: 'test',
      status: 'active',
      timestamp: '2026-12-01T00:00:00.000Z',
      topic,
    } as const;
    yield* fs.writeFileString(path.join(root, `${topic}.md`), formatMemoryDocument('MEMORY', metadata, body));
  }
  const handoffs = path.join(home, 'data/local/user/me/memories/handoffs/active/shop');
  yield* fs.makeDirectory(handoffs, {recursive: true});
  const handoff = {
    kind: 'handoff',
    project: 'shop',
    sourceAgentClient: 'test',
    status: 'active',
    timestamp: '2026-12-01T00:00:00.000Z',
    topic: 'open-task',
  } as const;
  yield* fs.writeFileString(
    path.join(handoffs, 'open-task.md'),
    formatMemoryDocument('HANDOFF', handoff, 'Finish the work on the receipts.'),
  );
  const index = yield* loadRecallIndexData(config, {includeInactive: false});
  const topics = (deadlineMilliseconds: number, mode: 'brief' | 'resume' = 'brief', task = TASK) => {
    const {memory} = planContextBrief({
      budgetTokens: 1_250,
      mode,
      scope: {callerCwd: '/workspace/shop', kind: 'repository', project: 'shop'},
      task,
    });
    return makeReadDeadline(deadlineMilliseconds).pipe(
      Effect.flatMap(deadline => retrieveContextBriefMemoryEvidence(config, memory, undefined, deadline)),
      Effect.map(({candidates}) => EffectArray.map(candidates, candidate => candidate.topic)),
    );
  };
  return {config, index, topics};
});

describe('Context Brief memory order', () => {
  effectIt.effect(
    'puts the memory that fits the meaning of the task first and leaves weak and superseded ones out',
    () =>
      Effect.gen(function* () {
        const {index, topics} = yield* fixture;
        meaning.read = Effect.succeed({
          result: {
            corpusGeneration: Option.fromUndefinedOr(index.generation),
            scores: Option.some(
              new Map([
                [uriOf('provider-limits'), 0.95],
                [uriOf('loading-button'), 0.4],
                [uriOf('old-button'), 0.4],
                [uriOf('office-plants'), 0.1],
              ]),
            ),
            warning: Option.none(),
          },
          status: 'available',
        } satisfies McpRecallSemanticScoresResult);
        expect(yield* topics(15_000)).toEqual(['provider-limits', 'loading-button']);
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('uses words when the meaning scores do not come in time, one shared word is not enough', () =>
    Effect.gen(function* () {
      const {topics} = yield* fixture;
      meaning.read = Effect.never;
      expect(yield* topics(2_200)).toEqual(['till-log']);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('finds the active handoff for a vague resume task', () =>
    Effect.gen(function* () {
      const {topics} = yield* fixture;
      meaning.read = Effect.never;
      expect(yield* topics(2_200, 'resume', 'Continue the work')).toEqual(['open-task']);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('chooses a handoff by the words of the task, then by the branch, then by the time', () =>
    Effect.gen(function* () {
      const {config} = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const callerCwd = path.join(config.agentContextHome, 'shop');
      const withoutHandoff = path.join(config.agentContextHome, 'florist');
      for (const command of [
        ['git', 'init', '-q', withoutHandoff],
        ['git', 'init', '-q', '-b', 'f/now', callerCwd],
        ['git', '-C', callerCwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x', '--allow-empty'],
      ])
        expect(Bun.spawnSync(command).exitCode).toBe(0);
      const handoff = (
        project: string,
        topic: string,
        sourceBranch: string,
        day: number,
        body: string,
        more: Partial<MemoryMetadata> = {},
      ) =>
        Effect.gen(function* () {
          const directory = path.join(config.agentContextHome, 'data/local/user/me/memories/handoffs/active', project);
          yield* fs.makeDirectory(directory, {recursive: true});
          yield* fs.writeFileString(
            path.join(directory, `${topic}.md`),
            formatMemoryDocument(
              'HANDOFF',
              {
                kind: 'handoff',
                project,
                sourceAgentClient: 'mcp',
                sourceBranch,
                status: 'active',
                timestamp: `2026-12-0${day}T00:00:00.000Z`,
                topic,
                ...more,
              },
              body,
            ),
          );
        });
      yield* handoff('shop', 'older', 'f/now', 2, 'task: count the drawers');
      yield* handoff('shop', 'newest', 'f/now', 3, 'task: print the receipts twice');
      yield* handoff('shop', 'refunds', 'f/refunds', 4, 'task: export the refunds of last week');
      yield* handoff(
        'shop',
        'session-start',
        'f/hooks',
        5,
        `task: list the drawers\nblockers: none\nrepo: shop\n${EffectString.repeat(50)('Many lines. ')}\nopen: ask the owner today`,
      );
      // A handoff that another one replaced is never chosen, also when it is the newest.
      const replacedId = `tn_${EffectString.repeat(32)('1')}`;
      yield* handoff('shop', 'replaced', 'f/old', 6, 'task: wrap the parcels', {
        memoryId: replacedId,
        schemaVersion: 10,
      });
      yield* handoff('shop', 'merged', 'next', 5, 'task: weigh the boxes', {
        memoryId: `tn_${EffectString.repeat(32)('2')}`,
        relations: [{type: 'supersedes', uri: `threadnote://memory/${replacedId}`}],
        schemaVersion: 10,
      });
      yield* handoff('shop', 'shop-next-step', 'f/next', 5, 'task: measure the shelves');
      yield* handoff('shop', 'invoice-export', 'f/invoices', 1, 'task: fix the invoice export');
      yield* handoff('shop', 'curtain-wash', 'f/now', 1, 'task: use warm water');
      yield* handoff('shop', 'curtain-hang', 'f/rails', 4, 'task: use the rails');
      yield* handoff('bakery', 'foreign', 'f/now', 6, 'task: continue to bake the bread');
      const decisions = path.join(config.agentContextHome, 'data/local/user/me/memories/durable/projects/shop');
      yield* fs.makeDirectory(decisions, {recursive: true});
      yield* fs.writeFileString(
        path.join(decisions, 'lamp-rule.md'),
        formatMemoryDocument(
          'MEMORY',
          {
            kind: 'durable',
            project: 'shop',
            sourceAgentClient: 'mcp',
            status: 'active',
            timestamp: '2026-12-01T00:00:00.000Z',
            topic: 'lamp-rule',
          },
          'Fix the lamp only with the spare fuse.',
        ),
      );
      yield* loadRecallIndexData(config, {forceRefresh: true, includeInactive: false});
      meaning.read = Effect.fail('no model');
      const brief = Effect.fn(function* (task: string, mode: 'default' | 'resume' = 'resume', cwd = callerCwd) {
        const {structuredContent} = yield* compileContextBrief(config, {
          budgetTokens: 1_250,
          ...(mode === 'default' ? {} : {mode}),
          responseFormat: 'agent',
          scope: {callerCwd: cwd, kind: 'repository'},
          task,
        });
        const why = Option.getOrUndefined(
          Option.map(
            EffectArray.findFirst(structuredContent.coverage.gaps, EffectString.startsWith('resume-handoff-')),
            EffectString.replace('resume-handoff-', ''),
          ),
        );
        // A handoff that the task does not clearly name is never the whole answer.
        expect(structuredContent.evidenceState === 'sufficient' && why !== undefined, task).toBe(false);
        return {
          decisions: EffectArray.map(structuredContent.durableDecisions, ({topic}) => topic),
          mode: structuredContent.mode,
          noneFits: EffectArray.some(
            structuredContent.coverage.gaps,
            EffectString.startsWith('no-project-memory-matches-task'),
          ),
          topic: structuredContent.activeHandoffs[0]?.topic,
          warnings: structuredContent.stalenessAndConflicts.length,
          why,
        };
      });
      const [resume, byDefault] = ['resume', 'default'] as const;
      type Case = readonly [task: string, mode: 'default' | 'resume', topic: string | undefined, why?: string];
      const check = (cases: readonly Case[]) =>
        Effect.forEach(
          cases,
          ([task, mode, topic, why]) =>
            brief(task, mode).pipe(
              Effect.map(found =>
                expect({mode: found.mode, topic: found.topic, why: found.why}, `${mode}: ${task}`).toEqual({
                  mode: topic === undefined ? 'brief' : 'resume',
                  topic,
                  why,
                }),
              ),
            ),
          {concurrency: 4},
        );

      yield* check([
        ['Continue the shop work', resume, 'newest', 'chosen-by-branch-and-time'],
        ['Continue to export the refunds', resume, 'refunds'],
        ['Continue the session start work', resume, 'session-start'],
        ['Continue the work on `f/next`.', resume, 'shop-next-step'],
        ['Continue on `f/next`, not the refunds', resume, 'shop-next-step'],
        ['Continue the invoice export', resume, 'invoice-export'],
        // One word of several does not name the handoff.
        ['Continue the shop invoice', resume, 'invoice-export'],
        ['Check the start of the lamp session', 'resume', 'session-start', 'fits-only-in-part'],
        ['Send the invoice to Berlin', resume, 'invoice-export', 'fits-only-in-part'],
        ['Fix the invoice for Berlin', resume, 'invoice-export', 'fits-only-in-part'],
        ['Review docs/invoice-form.md', resume, 'invoice-export', 'fits-only-in-part'],
        // Between equal fits the branch decides.
        ['Continue the curtain work', resume, 'curtain-wash'],
        // Without a mode, only a task that asks for nothing else resumes.
        ['Continue the last work', byDefault, 'newest', 'chosen-by-branch-and-time'],
        ['Continue the work on f/now', byDefault, 'newest'],
        ['Fix the lamp', byDefault, undefined],
        // A path is not the name of a branch, and a question is not a wish to go on.
        ['Finish src/parser.ts', byDefault, undefined],
        ['What is the current branch?', byDefault, undefined],
      ]);
      // The decision fits the task and names no code. It stays next to the handoff that no word chose.
      expect(yield* brief('Fix the lamp')).toEqual({
        decisions: ['lamp-rule'],
        mode: 'resume',
        noneFits: false,
        topic: 'newest',
        warnings: 0,
        why: 'chosen-by-branch-and-time',
      });
      expect(yield* brief('Continue the last work', resume, withoutHandoff)).toEqual({
        decisions: [],
        mode: 'resume',
        noneFits: true,
        topic: undefined,
        warnings: 0,
        why: undefined,
      });
      // A branch without a handoff gets the newest one of the project, with the name of its branch.
      expect(Bun.spawnSync(['git', '-C', callerCwd, 'switch', '-qc', 'f/empty']).exitCode).toBe(0);
      yield* check([
        ['Continue the last work', resume, 'merged', 'of-another-branch:next'],
        ['continue', byDefault, 'merged', 'of-another-branch:next'],
        ['Continue the work on f/old', resume, 'merged', 'of-another-branch:next'],
        ['Continue to wrap the parcels', resume, 'merged', 'of-another-branch:next'],
        ['Start the work on f/other: paint the door', resume, 'merged', 'of-another-branch:next'],
        ['Send the invoice to Berlin', resume, 'invoice-export', 'of-another-branch:f/invoices'],
        ['Continue to export the refunds', resume, 'refunds'],
      ]);
      expect(Bun.spawnSync(['git', '-C', callerCwd, 'switch', '-q', 'f/now']).exitCode).toBe(0);
      // The brief reads only the project of the folder, so it skips a newer handoff of another configured name.
      yield* handoff('acme', 'configured', 'f/now', 7, 'task: paint the wall');
      yield* fs.writeFileString(
        config.manifestPath,
        `version: 1\nprojects:\n  - name: acme\n    path: ${JSON.stringify(callerCwd)}\n    uri: threadnote://resources/repos/acme\n    seed: []\n`,
      );
      yield* check([['Fix the lamp', resume, 'newest', 'chosen-by-branch-and-time']]);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('reads further down the ranking when the first memories do not belong to the repository', () =>
    Effect.gen(function* () {
      const {config} = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const memories = path.join(config.agentContextHome, 'data/local/user/me/memories');
      const task = 'Rotate the signing key of the release';
      // An unconfigured checkout of `shop`: a memory without a project must cite it.
      for (const command of [
        ['git', 'init', '-q', config.agentContextHome],
        ['git', '-C', config.agentContextHome, 'remote', 'add', 'origin', 'https://example.com/acme/shop.git'],
      ])
        expect(Bun.spawnSync(command).exitCode).toBe(0);
      const write = (directory: string, project: string | undefined, topic: string, body: string) =>
        Effect.gen(function* () {
          const metadata = {
            kind: 'durable',
            ...(project === undefined ? {} : {project}),
            sourceAgentClient: 'test',
            status: 'active',
            timestamp: '2026-12-01T00:00:00.000Z',
            topic,
          } as const;
          yield* fs.makeDirectory(path.join(memories, directory), {recursive: true});
          yield* fs.writeFileString(
            path.join(memories, directory, `${topic}.md`),
            formatMemoryDocument('MEMORY', metadata, body),
          );
        });
      yield* write('durable/general', undefined, 'first-key', `${task}. ${task}.`);
      yield* write('durable/general', undefined, 'second-key', `${task}, then publish.`);
      yield* write('durable/projects/shop', 'shop', 'key-owner', 'Ask the owner before you rotate a signing key.');
      yield* loadRecallIndexData(config, {forceRefresh: true, includeInactive: false});
      meaning.read = Effect.never;
      const {memory} = planContextBrief({
        budgetTokens: 1_250,
        mode: 'brief',
        scope: {callerCwd: config.agentContextHome, kind: 'repository'},
        task,
      });
      const deadline = yield* makeReadDeadline(2_200);
      const {candidates} = yield* retrieveContextBriefMemoryEvidence(
        config,
        {...memory, candidateLimit: 1},
        undefined,
        deadline,
      );
      expect(EffectArray.map(candidates, candidate => candidate.topic)).toEqual(['key-owner']);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('tells a home without notes from a home whose index is missing', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const {config} = yield* fixture;
      meaning.read = Effect.fail('no model');
      const memoryGaps = compileContextBrief(config, {
        budgetTokens: 1_250,
        mode: 'brief',
        scope: {callerCwd: config.agentContextHome, kind: 'repository', project: 'shop'},
        task: TASK,
      }).pipe(
        Effect.map(({structuredContent}) =>
          EffectArray.filter(structuredContent.coverage.gaps, gap =>
            ['memory-index-not-ready', 'memory-recall-unavailable', 'no-notes-stored-yet'].includes(gap),
          ),
        ),
      );
      yield* fs.remove(path.join(config.agentContextHome, 'indexes'), {recursive: true});
      expect(yield* memoryGaps).toEqual(['memory-index-not-ready', 'memory-recall-unavailable']);
      const memories = path.join(config.agentContextHome, 'data/local/user/me/memories');
      yield* fs.remove(memories, {recursive: true});
      const project = path.join(memories, 'durable/projects/.dotfiles');
      yield* fs.makeDirectory(project, {recursive: true});
      yield* fs.writeFileString(path.join(memories, '.DS_Store'), '');
      expect(yield* memoryGaps).toEqual(['no-notes-stored-yet']);
      yield* fs.writeFileString(path.join(project, 'shell.md'), 'A note.');
      expect(yield* hasLocalMemoryNotes(config)).toBe(true);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('finds the note of an unconfigured project by words, and names the gap only when none matches', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const {config} = yield* fixture;
      const repository = path.join(config.agentContextHome, 'payments');
      for (const command of [
        ['git', 'init', '-q', repository],
        ['git', '-C', repository, 'remote', 'add', 'origin', 'https://example.com/acme/payments.git'],
      ])
        expect(Bun.spawnSync(command).exitCode).toBe(0);
      const notes = path.join(config.agentContextHome, 'data/local/user/me/memories/durable/projects/payments');
      yield* fs.makeDirectory(notes, {recursive: true});
      const metadata = {
        kind: 'durable',
        project: 'payments',
        sourceAgentClient: 'test',
        status: 'active',
        timestamp: '2026-12-01T00:00:00.000Z',
        topic: 'provider-rate-rule',
      } as const;
      const body =
        'Refunds must not use sendPayment. The provider books a refund sent through the payment endpoint as a charge.';
      yield* fs.writeFileString(
        path.join(notes, 'provider-rate-rule.md'),
        formatMemoryDocument('MEMORY', metadata, body),
      );
      const index = yield* loadRecallIndexData(config, {forceRefresh: true, includeInactive: false});
      meaning.read = Effect.fail('no model');
      const brief = Effect.fn(function* (task: string) {
        const scope = {callerCwd: repository, kind: 'repository'} as const;
        const {memory} = planContextBrief({budgetTokens: 1_250, mode: 'brief', scope, task});
        const {candidates, gaps} = yield* retrieveContextBriefMemoryEvidence(config, memory);
        return {gaps, topics: EffectArray.map(candidates, candidate => candidate.topic)};
      });

      expect(yield* brief('Add a refundPayment function in src/refund.ts. It takes the payment to refund.')).toEqual({
        gaps: [],
        topics: ['provider-rate-rule'],
      });
      expect(yield* brief('Rename the npm script that runs the linter')).toEqual({
        gaps: ['no-project-memory-matches-task-words'],
        topics: [],
      });
      meaning.read = Effect.succeed({
        result: {
          corpusGeneration: Option.fromUndefinedOr(index.generation),
          scores: Option.some(
            new Map([['threadnote://user/me/memories/durable/projects/payments/provider-rate-rule.md', 0.05]]),
          ),
          warning: Option.none(),
        },
        status: 'available',
      } satisfies McpRecallSemanticScoresResult);
      expect(yield* brief('Rename the npm script that runs the linter')).toEqual({
        gaps: ['no-project-memory-matches-task'],
        topics: [],
      });
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );
});
