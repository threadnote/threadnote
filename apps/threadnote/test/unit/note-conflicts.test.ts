import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Console,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Path,
  Schedule,
  Stdio,
  Stream,
} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {
  LocalDecisionRuntime,
  type LocalDecisionRequest,
  type LocalDecisionResult,
} from '@threadnote/inference/engine/decider';
import {GenerationFailed} from '@threadnote/inference/engine/errors';
import {CORE_GENERATION_MODEL_ID} from '@threadnote/inference/models/builtin';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {SystemInfo} from '@threadnote/platform/system';
import {runCodeBriefEditHook} from '../../src/context_brief/edit_hook.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {
  NOTE_CONFLICT_DIRECTORY,
  NOTE_CONFLICT_MAXIMUM_NOTES,
  NOTE_CONFLICT_THRESHOLD,
  NOTE_CONFLICT_WAIT_MILLISECONDS,
  withNoteConflictReceipt,
} from '../../src/memory/note_conflicts.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeNoteSaveFixture} from '../helpers/note-save-fixture.js';

const RETRY = 'Applies to: a retry\nInvariant: retry three times';
const NO_RETRY = 'Applies to: a retry\nInvariant: never retry';

type Option = 'both' | 'contradicts' | 'same' | 'updated';
const answers = (request: LocalDecisionRequest, option: Option, probability: number): LocalDecisionResult => ({
  _tag: 'answers',
  items: EffectArray.map(request.items, () => ({
    relation: {
      choice: option,
      probabilities: {both: 0, contradicts: 0, same: 0, updated: 0, [option]: probability},
      type: 'choice',
    },
  })),
});

/** A ready model whose answer the test sets. `requests` keeps each question. */
const makeModel = Effect.gen(function* () {
  const requests: LocalDecisionRequest[] = [];
  const model = {
    decide: (request: LocalDecisionRequest): Effect.Effect<LocalDecisionResult, GenerationFailed> =>
      Effect.succeed(answers(request, 'contradicts', 0.99)),
    installed: true,
    requests,
  };
  const store = yield* LocalModelStore;
  return {
    model,
    /** Selects the model in the home and gives the effect the decision service. */
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(LocalDecisionRuntime, {
          decide: request =>
            Effect.suspend(() => {
              requests.push(request);
              return model.decide(request);
            }),
        }),
        Effect.provideService(LocalModelStore, {
          ...store,
          install: () => Effect.die('The check must not install a model.'),
          status: (_home, selected) =>
            Effect.succeed({
              bytes: 0,
              installed: model.installed,
              modelId: selected.id,
              partialBytes: 0,
              path: '/models/fake',
              verified: model.installed,
            }),
        }),
      ),
    select: Effect.fn(function* (home: string) {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${home}/models`, {recursive: true});
      yield* fs.writeFileString(
        `${home}/models/selection.json`,
        JSON.stringify({roles: {generation: CORE_GENERATION_MODEL_ID}, version: 1}),
      );
    }),
  };
});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const {config, home, repo, save} = yield* makeNoteSaveFixture('threadnote-note-conflicts-');
  const {model, provide, select} = yield* makeModel;
  yield* select(home);
  const directory = path.join(home, NOTE_CONFLICT_DIRECTORY);
  return {
    directory,
    /** What the edit hook adds for `src/retry.ts`. */
    hookText: Effect.gen(function* () {
      const lines: string[] = [];
      const console = yield* Console.Console;
      const stdio = yield* Stdio.Stdio;
      const payload = {cwd: repo, tool_input: {file_path: path.join(repo, 'src/retry.ts')}, tool_name: 'Edit'};
      yield* provide(runCodeBriefEditHook(config)).pipe(
        Effect.provideService(Console.Console, {...console, log: (...args) => lines.push(String(args[0]))}),
        Effect.provideService(Stdio.Stdio, {
          ...stdio,
          stdin: Stream.make(new TextEncoder().encode(JSON.stringify(payload))),
        }),
      );
      return EffectArray.join(lines, '\n');
    }),
    model,
    pairs: fs.readDirectory(directory).pipe(Effect.orElseSucceed((): string[] => [])),
    save: (input: Readonly<Record<string, unknown>>) =>
      Effect.map(provide(save(input)), saved => ({
        ...saved,
        warnings: EffectArray.filter(saved.texts, EffectString.includes('can contradict')),
      })),
  };
});

const live = <A, E, R>(effect: Effect.Effect<A, E, R>) => TestClock.withLive(effect);

describe('contradictions between notes', () => {
  effectIt.effect(
    'a save warns for a contradiction on the same file, and the hook marks the pair until it closes',
    () =>
      Effect.gen(function* () {
        const {directory, hookText, model, pairs, save} = yield* fixture;
        const fs = yield* FileSystem.FileSystem;
        const old = yield* save({text: RETRY, topic: 'old'});
        // Notes about another file, and other kinds, are not compared.
        yield* save({codeRefs: ['src/other.ts'], text: 'Applies to: x\nInvariant: y', topic: 'elsewhere'});
        yield* save({codeRefs: [], kind: 'handoff', text: 'task: retry', topic: 'old'});
        expect(model.requests).toEqual([]);

        const saved = yield* save({text: NO_RETRY, topic: 'new'});
        expect(saved).toMatchObject({failed: false, structured: {possibleContradictions: [old.uri]}});
        expect(saved.warnings).toEqual([expect.stringContaining(`"Applies to: a retry" (${old.uri})`)]);
        expect(saved.warnings[0]).toContain(`replaceUri: "${old.uri}"`);
        expect(saved.warnings[0]).toContain(`{"type":"related_to","uri":"${old.uri}"}`);
        expect(saved.warnings[0]).not.toContain('ask the user');
        expect(model.requests).toHaveLength(1);
        expect(model.requests[0].items).toHaveLength(1);
        expect(model.requests[0].items[0].document).toMatch(/<stored-text>.*three times.*<new-text>.*never retry/su);

        // The record has only identifiers and hashes.
        const [pair, ...others] = yield* pairs;
        expect(others).toEqual([]);
        expect(pair).toMatch(/^tn_[\w-]+\.[0-9a-f]{32}\.tn_[\w-]+\.[0-9a-f]{32}$/u);
        expect(yield* fs.readFileString(`${directory}/${pair}`)).toBe('');
        const marked = yield* hookText;
        expect(marked).toContain('It can contradict an older memory:');
        expect(marked).toContain('It can contradict a newer memory:');
        expect(model.requests).toHaveLength(1);

        // Each of the two actions closes the pair, and a pair with a relation is not compared again.
        const related = yield* save({
          relations: [{type: 'related_to', uri: old.uri}],
          replaceUri: saved.uri,
          text: NO_RETRY,
          topic: 'new',
        });
        expect(related).toMatchObject({failed: false, warnings: []});
        expect(model.requests).toHaveLength(1);
        expect(yield* hookText).not.toContain('It can contradict');
        yield* save({replaceUri: saved.uri, text: NO_RETRY, topic: 'new'});
        expect(yield* hookText).toContain('It can contradict');
        model.decide = request => Effect.succeed(answers(request, 'same', 0.99));
        expect(yield* save({replaceUri: old.uri, text: `${NO_RETRY}.`, topic: 'old'})).toMatchObject({
          failed: false,
          warnings: [],
        });
        expect(yield* pairs).toEqual([]);
        expect(yield* hookText).not.toContain('It can contradict');
      }).pipe(live, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('other answers, a weak answer, an error and a missing model give no warning', () =>
    Effect.gen(function* () {
      const {model, pairs, save} = yield* fixture;
      const system = yield* SystemInfo;
      yield* save({text: RETRY, topic: 'old'});
      let count = 0;
      const silent = Effect.fn(function* (calls: number) {
        const before = model.requests.length;
        count += 1;
        const saved = yield* save({text: `${NO_RETRY} ${count}`, topic: `new-${count}`});
        expect(saved).toMatchObject({failed: false, warnings: []});
        expect(model.requests).toHaveLength(before + calls);
      });
      const results: readonly ((request: LocalDecisionRequest) => ReturnType<typeof model.decide>)[] = [
        request => Effect.succeed(answers(request, 'same', 0.99)),
        request => Effect.succeed(answers(request, 'updated', 0.99)),
        request => Effect.succeed(answers(request, 'both', 0.99)),
        request => Effect.succeed(answers(request, 'contradicts', NOTE_CONFLICT_THRESHOLD - 0.01)),
        () => Effect.succeed({_tag: 'timeout'}),
        () => Effect.fail(GenerationFailed.make({cause: 'test', message: 'failed', modelId: CORE_GENERATION_MODEL_ID})),
        () => Effect.die('worker defect'),
      ];
      for (const decide of results) {
        model.decide = decide;
        yield* silent(1);
      }
      expect(model.requests.at(-1)?.items).toHaveLength(NOTE_CONFLICT_MAXIMUM_NOTES);
      // Of a long note, the model reads the action card.
      model.decide = request => Effect.succeed(answers(request, 'both', 0.99));
      yield* save({text: `${NO_RETRY}\n\n${EffectString.repeat(400)('history ')}`, topic: 'long'});
      expect(model.requests.at(-1)?.items[0].document).toMatch(/<new-text>[^<]*never retry\s*<\/new-text>/u);
      model.decide = request => Effect.succeed(answers(request, 'contradicts', 0.99));
      yield* silent(0).pipe(
        Effect.provideService(
          SystemInfo,
          SystemInfo.of({
            ...system,
            environment: () => ({...system.environment(), THREADNOTE_LOCAL_DECISIONS: 'off'}),
          }),
        ),
      );
      model.installed = false;
      yield* silent(0);
      expect(yield* pairs).toEqual([]);
    }).pipe(live, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a save waits at most ten seconds, and a later answer goes to the record', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-note-conflicts-late-'});
      const {model, provide, select} = yield* makeModel;
      yield* select(home);
      const config = {account: 'local', agentContextHome: home, agentId: 'test', manifestPath: 'none', user: 'tester'};
      const root = 'threadnote://user/tester/memories';
      const write = Effect.fn(function* (folder: string, memoryId: string, body: string) {
        const relative = `${folder}durable/projects/p/retry.md`;
        const file = path.join(home, 'data/local/user/tester/memories', relative);
        yield* fs.makeDirectory(path.dirname(file), {recursive: true});
        yield* fs.writeFileString(
          file,
          formatMemoryDocument(
            'MEMORY',
            {
              kind: 'durable',
              memoryId,
              project: 'p',
              sourceAgentClient: 'test',
              status: 'active',
              timestamp: '2026-12-23T10:00:00.000Z',
              topic: 'retry',
            },
            body,
          ),
        );
        return `${root}/${relative}`;
      });
      const check = (memoryUri: string) =>
        provide(withNoteConflictReceipt(config, {content: [], structuredContent: {memoryUri}}, [root]));

      const privateUri = yield* write('', 'tn_private', RETRY);
      // Without another note, the check ends with no time on the clock.
      expect(yield* check(privateUri)).toEqual({content: [], structuredContent: {memoryUri: privateUri}});
      const sharedUri = yield* write('shared/team/', 'tn_shared', NO_RETRY);

      const asked = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<LocalDecisionResult>();
      model.decide = () => Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(answer));
      const waiting = yield* Effect.forkChild(check(privateUri));
      yield* Deferred.await(asked);
      yield* TestClock.adjust(NOTE_CONFLICT_WAIT_MILLISECONDS - 1);
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      expect(yield* Fiber.join(waiting)).toEqual({content: [], structuredContent: {memoryUri: privateUri}});
      yield* Deferred.succeed(answer, answers(model.requests[0], 'contradicts', 0.99));
      const pairs = fs.readDirectory(path.join(home, NOTE_CONFLICT_DIRECTORY));
      const recorded = pairs.pipe(
        Effect.orElseSucceed((): string[] => []),
        Effect.repeat({schedule: Schedule.spaced(10), until: names => names.length > 0}),
      );
      expect(yield* live(recorded)).toHaveLength(1);

      // The user decides about a shared note. A shared note cannot name a private one.
      model.decide = request => Effect.succeed(answers(request, 'contradicts', 0.99));
      const texts = (result: Effect.Success<ReturnType<typeof check>>) =>
        EffectArray.flatMap(result.content, part => (part.type === 'text' ? [part.text] : []));
      const [toShared] = texts(yield* check(privateUri));
      expect(toShared).toContain(sharedUri);
      expect(toShared).toContain('ask the user');
      expect(toShared).toContain('related_to');
      const [toPrivate] = texts(yield* check(sharedUri));
      expect(toPrivate).toContain(`replaceUri: "${privateUri}"`);
      expect(toPrivate).not.toContain('ask the user');
      expect(toPrivate).not.toContain('related_to');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
