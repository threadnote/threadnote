import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Option, Path, String as EffectString} from 'effect';
import {describe, expect, vi} from 'vitest';
import {planContextBrief} from '@threadnote/context/planner';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import {makeReadDeadline} from '@threadnote/platform/read_deadline';
import {loadRecallIndexData} from '@threadnote/recall/index';
import type {McpRecallSemanticScoresResult} from '@threadnote/recall/semantic_scores';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {TestClock} from 'effect/testing';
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
  return {index, topics};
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

  effectIt.effect('orders by words when the meaning scores do not come in time, one shared word is not enough', () =>
    Effect.gen(function* () {
      const {topics} = yield* fixture;
      meaning.read = Effect.never;
      expect(yield* topics(2_200)).toEqual(['till-log', 'loading-button']);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('finds the active handoff for a vague resume task', () =>
    Effect.gen(function* () {
      const {topics} = yield* fixture;
      meaning.read = Effect.never;
      expect(yield* topics(2_200, 'resume', 'Continue the work')).toEqual(['open-task']);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );
});
