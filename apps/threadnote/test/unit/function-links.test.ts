import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Context,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {captureMemoryCodeCitations, MemoryCodeCitationCaptureError} from '@threadnote/context/citation/capture';
import {
  readContextHealthCitationEvidence,
  validateContextBriefMemoryCitations,
  validateContextHealthCitationBatch,
} from '@threadnote/context/citation_validation';
import {createMemoryCodeCitation, type MemoryCodeCitationV1} from '@threadnote/memory/code/citation';
import {memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import {proposeTopicMaintenanceEnrollment} from '@threadnote/memory/topic-maintenance';
import {ResourceStore} from '@threadnote/store/resource-store';
import {observeTopicMaintenanceEvidence} from '@threadnote/context/topic_maintenance';
import {codeRefPaths} from '@threadnote/context/citation/declaration';
import {deriveRecallEligibilityPolicy} from '@threadnote/recall/eligibility';
import {CodeGraphParserPool, codeGraphParserPoolLayer} from '@threadnote/graph/parser_worker';
import {ParserWorkerOwnershipUnknown} from '@threadnote/graph/parser_worker_start_failure';
import {loadRecallIndex} from '@threadnote/recall/index';
import {runCommandEffect} from '@threadnote/platform/command';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import type {ContextBriefCitationValidationReceiptV2} from '@threadnote/context/types';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {buildCorpusInventory} from '../../src/memory/context/corpus_inventory.js';
import {compileContextBrief} from '../../src/context_brief/index.js';
import {readRecallCodeRefMemories} from '../../src/recall/code_refs.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const URI = 'threadnote://user/tester/memories/durable/projects/canonical/fixture.md';
const COUNTER = EffectArray.join(
  [
    'export class Counter {',
    '  increase(step: number): number {',
    '    return this.total + step;',
    '  }',
    '',
    '  total = 0;',
    '}',
    '',
    'export function reset(): string {',
    "  return 'reset';",
    '}',
    '',
    'export function other(): string {',
    "  return 'other';",
    '}',
    '',
  ],
  '\n',
);

/** A Git repository and a home with the graph off. */
const fixture = Effect.fn('test.functionLinks.fixture')(function* (files: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-function-links-'}));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(repo);
  const write = (file: string, content: string) => fs.writeFileString(path.join(repo, file), content);
  const git = (...args: string[]) =>
    runCommandEffect('git', ['-C', repo, '-c', 'user.name=F', '-c', 'user.email=f@example.invalid', ...args]);
  for (const [file, content] of EffectRecord.toEntries(files)) yield* write(file, content);
  yield* git('init', '--quiet');
  yield* git('add', '.');
  yield* git('commit', '--quiet', '-m', 'Fixture');
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    codeGraph: 'off',
    manifestPath: path.join(home, 'manifest.yaml'),
    user: 'tester',
  };
  const capture = (refs: readonly string[], options: {deliveredCommit?: string; omitUnresolved?: boolean} = {}) =>
    captureMemoryCodeCitations(config, {callerCwd: repo, declarationNames: true, refs, ...options});
  const refusal = (ref: string, options: {deliveredCommit?: string; omitUnresolved?: boolean} = {}) =>
    capture([ref], options).pipe(
      Effect.flip,
      Effect.filterOrElse(Schema.is(MemoryCodeCitationCaptureError), error => Effect.die(error)),
    );
  const scope = {callerCwd: repo, kind: 'repository' as const};
  const health = (citations: readonly MemoryCodeCitationV1[]) =>
    validateContextHealthCitationBatch(config, scope, [{codeCitations: citations, uri: URI}]).pipe(
      // The batch sorts the citations.
      Effect.map(({validations}) =>
        EffectArray.map(citations, ({id}) =>
          Option.getOrThrow(EffectArray.findFirst(validations[0].receipts, item => item.citationId === id)),
        ),
      ),
    );
  const brief = (citations: readonly MemoryCodeCitationV1[]) =>
    validateContextBriefMemoryCitations(config, scope, [
      {citationErrorCount: 0, codeCitations: citations, excerpt: '', kind: 'durable', rank: 1, uri: URI},
    ]).pipe(Effect.map(validations => validations[0].receipts));
  return {brief, capture, config, fs, git, health, home, path, refusal, repo, scope, write};
});

/** The fixture text with one more line above every declaration. */
const MOVED = `// A new first line.\n${COUNTER}`;
const RESET_CHANGED = EffectString.replace("'reset'", "'changed'")(COUNTER);

const recordWith = (citations: readonly MemoryCodeCitationV1[], topic = 'fixture') =>
  formatMemoryDocument(
    'MEMORY',
    {
      kind: 'durable',
      schemaVersion: 5,
      memoryId: `tn_${EffectString.padEnd(32, 'f')(topic === 'fixture' ? '' : topic)}`,
      visibility: 'personal',
      topic,
      project: 'canonical',
      status: 'active',
      sourceAgentClient: 'test',
      timestamp: '2026-10-03T15:00:00.000Z',
      codeCitations: citations,
    },
    'The function returns a fixed text.',
  );

describe('function links without the code graph', () => {
  effectIt.effect('cites one declaration by name, and a real file with the exact name first', () =>
    Effect.gen(function* () {
      const {capture, fs, home, path} = yield* fixture({
        'a.ts': `${COUNTER}\nexport const arrow = async () => {\n  return 3;\n};\n`,
        'a#reset.ts': 'export const file = 1;\n',
        'a.ts#other': 'a real file\n',
        'tool.py': 'class Tool:\n    def run(self):\n        return 1\n\n\ndef main():\n    return 2\n',
        'x#y.ts': 'export function inner() {\n  return 1;\n}\n',
      });
      const [method, fn, plain, named, inHash, python, arrow] = yield* capture([
        'a.ts#Counter.increase',
        'a.ts#reset',
        'a#reset.ts',
        'a.ts#other',
        'x#y.ts#inner',
        'tool.py#Tool.run',
        'a.ts#arrow',
        // The same declaration under its short name gives no second link.
        'a.ts#increase',
      ]);
      expect(method).toMatchObject({
        extractorSet: 'git-blob-v1',
        path: 'a.ts',
        target: {
          kind: 'symbol',
          language: 'typescript',
          name: 'increase',
          qualifiedName: 'Counter.increase',
          span: {endLine: 4, line: 2},
        },
      });
      expect(fn).toMatchObject({path: 'a.ts', target: {name: 'reset', span: {endLine: 11, line: 9}}});
      expect(plain).toMatchObject({path: 'a#reset.ts', target: {kind: 'file'}});
      expect(named).toMatchObject({path: 'a.ts#other', target: {kind: 'file'}});
      expect(inHash).toMatchObject({path: 'x#y.ts', target: {name: 'inner'}});
      expect(python).toMatchObject({path: 'tool.py', target: {language: 'python', qualifiedName: 'Tool.run'}});
      expect(arrow).toMatchObject({target: {name: 'arrow', span: {endLine: 19, line: 17}}});
      expect(yield* capture(['a.ts#increase', 'a.ts#Counter.increase'])).toHaveLength(1);
      expect(yield* fs.exists(path.join(home, 'indexes'))).toBe(false);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('cites the file of a path with a line, and a real file with the exact name first', () =>
    Effect.gen(function* () {
      const {capture, refusal} = yield* fixture({'a.ts': COUNTER, 'b.ts': '// b\n', 'b.ts:7': '// seven\n'});
      const pathsOf = (refs: readonly string[], options?: {omitUnresolved?: boolean}) =>
        Effect.map(capture(refs, options), found => EffectArray.map(found, ({path}) => path));
      expect(yield* pathsOf(['a.ts:3', 'b.ts:7', 'a.ts:3:1', 'b.ts:1-2', 'a.ts'])).toEqual(['a.ts', 'b.ts:7', 'b.ts']);
      expect(yield* pathsOf(['gone.ts:3', 'a.ts:3'], {omitUnresolved: true})).toEqual(['a.ts']);
      expect((yield* refusal('gone.ts:3')).message).toContain('gone.ts:3');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('refuses each name that does not identify one text, also when unresolved paths are dropped', () =>
    Effect.gen(function* () {
      const twin = '{\n  same() {\n    return 1;\n  }\n}\n';
      const {capture, config, git, refusal, repo} = yield* fixture({
        'a.ts': COUNTER,
        'broken.ts': `${COUNTER}\nexport function (\n`,
        'broken.py': 'def main():\n    return 2\n\ndef (:\n',
        'large.ts': `${COUNTER}//${EffectString.repeat(4 * 1_048_576)('x')}\n`,
        'names.ts': `export class A ${twin}export class B ${twin}`,
        'notes.yaml': 'reset: 1\n',
        'loop.ts': 'for (const item of [1]) {\n  item;\n}\n',
        'signature.dart': 'int main() {\n  return 1;\n}\n',
      });
      const head = EffectString.trim((yield* git('rev-parse', 'HEAD')).stdout);
      const cases = [
        ['a.ts#absent', 'the file has no such declaration'],
        ['a.ts#', 'the file has no such declaration'],
        ['names.ts#same', 'more than one declaration has this name'],
        ['names.ts#A.same', 'its text occurs more than once in the file'],
        ['broken.ts#reset', 'its file cannot be parsed'],
        ['broken.py#main', 'its file cannot be parsed'],
        ['large.ts#reset', 'its file cannot be parsed'],
        ['notes.yaml#reset', 'its file cannot be parsed'],
        ['signature.dart#main', 'the end of its text is not clear'],
        ['loop.ts#item', 'the end of its text is not clear'],
      ] as const;
      for (const [ref, reason] of cases) {
        const error = yield* refusal(ref, {omitUnresolved: true});
        const file = EffectString.split('#')(ref)[0];
        expect(error.message).toBe(`Cannot cite ${ref}: ${reason}. Cite the file path ${file} instead.`);
        // Only an error with a recovery becomes a reference for later.
        expect(error.recovery).toBeUndefined();
      }
      expect((yield* refusal('gone.ts#reset', {omitUnresolved: true})).message).toContain(
        'gone.ts is not a regular file in this checkout',
      );
      expect((yield* refusal('a.ts#reset', {deliveredCommit: head, omitUnresolved: true})).message).toContain(
        'only whole files',
      );
      // One refusal also stops the references that resolve.
      yield* capture(['a.ts', 'a.ts#absent'], {omitUnresolved: true}).pipe(Effect.flip);
      // A caller that did not ask for names keeps paths only.
      const paths = {callerCwd: repo, refs: ['a.ts#reset']};
      expect(yield* captureMemoryCodeCitations(config, paths).pipe(Effect.flip)).toMatchObject({
        message: 'Cannot cite a.ts#reset: this save can cite only whole files. Cite the file path a.ts instead.',
      });
      // A reference is one short line of the message.
      expect((yield* refusal(`a.ts#x\n\u2028${EffectString.repeat(5_000)('y')}`)).message).toMatch(
        /^Cannot cite a\.ts#x y{193}\u2026: [^\n]*$/u,
      );
      expect(yield* captureMemoryCodeCitations(config, {...paths, omitUnresolved: true})).toEqual([]);
      const {codeGraph: _off, ...graphOn} = config;
      const withGraph = yield* captureMemoryCodeCitations(graphOn, {...paths, declarationNames: true}).pipe(
        Effect.flip,
      );
      expect(withGraph).toMatchObject({
        message: 'Cannot cite a.ts#reset: this save can cite only whole files. Cite the file path a.ts instead.',
      });
      expect(withGraph).not.toHaveProperty('recovery');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('refuses a file that changes between its parser and Git', () =>
    Effect.gen(function* () {
      const {capture, fs, git, path, refusal, repo} = yield* fixture({'a.ts': COUNTER});
      // Git runs this filter when it hashes the file.
      yield* git('config', 'filter.edit.clean', 'echo "// New." >> a.ts; cat');
      yield* fs.writeFileString(path.join(repo, '.git', 'info', 'attributes'), 'a.ts filter=edit\n');
      expect((yield* refusal('a.ts#reset')).message).toContain('its file changed during the save');
      yield* git('config', 'filter.edit.clean', 'tr a-z A-Z');
      expect(yield* capture(['a.ts#reset', 'a.ts#other', 'a.ts'])).toHaveLength(3);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('stays exact while the text of the function is in the file, and changes with it', () =>
    Effect.gen(function* () {
      const {brief, capture, fs, git, health, path, repo, write} = yield* fixture({
        'a.ts': COUNTER,
        'b.ts': 'export const b = 1;\n',
      });
      const citations = yield* capture(['a.ts#reset', 'a.ts', 'b.ts']);
      const statuses = Effect.map(health(citations), receipts => EffectArray.map(receipts, ({status}) => status));
      expect(yield* statuses).toEqual(['exact', 'exact', 'exact']);
      for (const text of [
        MOVED,
        `${COUNTER}// A new last line.\n`,
        EffectString.replace("'other'", "'edited'")(COUNTER),
        // Line endings are not part of the text.
        EffectString.replaceAll('\n', '\r\n')(MOVED),
        // Characters of more than one byte move the bytes, not the columns.
        `// \u{1f600} \u00e9\n${COUNTER}`,
      ]) {
        yield* write('a.ts', text);
        expect(yield* statuses).toEqual(['exact', 'changed', 'exact']);
      }
      yield* write('a.ts', MOVED);
      expect((yield* health(citations))[0]).toMatchObject({
        observedPath: 'a.ts',
        observedSpan: {endLine: 12, line: 10},
        reason: 'exact',
        strategy: 'file-path',
        validatorVersion: 2,
      });
      expect(EffectArray.map(yield* brief(citations), ({status}) => status)).toEqual(['exact', 'changed', 'exact']);
      yield* write('a.ts', RESET_CHANGED);
      expect(yield* statuses).toEqual(['changed', 'changed', 'exact']);
      yield* write('a.ts', `${MOVED}//${EffectString.repeat(4 * 1_048_576)('x')}\n`);
      expect(yield* statuses).toEqual(['unknown', 'changed', 'exact']);
      yield* fs.remove(path.join(repo, 'a.ts'));
      expect(yield* statuses).toEqual(['deleted', 'deleted', 'exact']);
      yield* git('checkout', '--', 'a.ts');
      expect(yield* statuses).toEqual(['exact', 'exact', 'exact']);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('changes when code continues after the stored end of the declaration', () =>
    Effect.gen(function* () {
      const cases = [
        ['last.py#f', 'def f(x):\n    log(x)\n', 'def f(x):\n    log(x)\n    send(x)\n'],
        ['unindented.py#f', 'def f(x):\n    log(x)\n', 'def f(x):\n    log(x)\n# Next.\n    send(x)\n'],
        ['semicolon.py#f', 'def f(x):\n    log(x)\n', 'def f(x):\n    log(x);\n    send(x)\n'],
        ['value.py#f', 'def f(x):\n    return x\n', 'def f(x):\n    return x // 2\n'],
        [
          'class.py#C',
          'class C:\n    def a(self):\n        pass\n',
          'class C:\n    def a(self):\n        pass\n\n    b = 1\n',
        ],
        ['arrow.ts#f', 'export const f = (a: number) => a\n', 'export const f = (a: number) => a + 1\n'],
        ['chain.ts#f', 'export const f = (a: A) =>\n  a.b()\n', 'export const f = (a: A) =>\n  a.b()\n    .c()\n'],
        [
          'comment.ts#f',
          'export const f = (a: number) => a\n',
          'export const f = (a: number) => a /* b */ + 1 /* c */\n',
        ],
        ['operator.ts#f', 'export const f = (a: A) => a\n', 'export const f = (a: A) => a\n|| 1\n'],
        ['plus.ts#f', 'export const f = (a: number) => a\n', 'export const f = (a: number) => a\n+ 1\n'],
        // An increment and a closing tag do not continue the line above.
        ['divide.js#f', 'export const f = a => a\n++globalThis.n\n', 'export const f = a => a\n/ 2\n'],
        ['tag.php#f', '<?php\nfunction f($a) { return $a; }\n?>\n', '<?php\nfunction f($a) { return 1; }\n?>\n'],
        ['union.ts#T', "export type T = 'a'\n", "export type T = 'a' | 'b'\n"],
        ['body.kt#f', 'fun f(a: Int) = a\n', 'fun f(a: Int) = a + 1\n'],
      ] as const;
      const file = (ref: string) => EffectString.split('#')(ref)[0];
      const {capture, health, write} = yield* fixture(
        EffectRecord.fromEntries(EffectArray.map(cases, ([ref, before]) => [file(ref), before] as const)),
      );
      const links: MemoryCodeCitationV1[] = [];
      for (const [ref] of cases) links.push(...(yield* capture([ref])));
      const statuses = Effect.map(health(links), receipts =>
        EffectArray.map(receipts, ({status}, index) => `${cases[index][0]} ${status}`),
      );
      // New code after the declaration is not part of it.
      for (const [ref, before] of cases) {
        const python = EffectString.endsWith('.py')(file(ref));
        yield* write(
          file(ref),
          `${before}${python ? '    # A note.\n\n\nother = 1\n' : '\n/** A note. */\nclass Other {}\n'}`,
        );
      }
      expect(yield* statuses).toEqual(EffectArray.map(cases, ([ref]) => `${ref} exact`));
      for (const [ref, , after] of cases) yield* write(file(ref), after);
      expect(yield* statuses).toEqual(EffectArray.map(cases, ([ref]) => `${ref} changed`));
      // The text at another line still counts when the first place continues.
      yield* write('last.py', 'def f(x):\n    log(x)\n    send(x)\n\n\ndef f(x):\n    log(x)\n');
      expect((yield* health([links[0]]))[0]).toMatchObject({observedSpan: {line: 6}, status: 'exact'});
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'stops a hostile parse and the wait for a busy parser, and refuses the save',
    () =>
      Effect.gen(function* () {
        const {refusal} = yield* fixture({'good.ts': COUNTER, 'hostile.py': EffectString.repeat(200_000)('[')});
        const pool = yield* CodeGraphParserPool;
        const free = yield* Deferred.make<void>();
        const returned = yield* Deferred.make<void>();
        const busy = CodeGraphParserPool.of({
          ...pool,
          // The real pool also waits for a free worker without an interrupt.
          extract: () =>
            Effect.acquireUseRelease(
              Deferred.await(free),
              () => Effect.never,
              () => Deferred.succeed(returned, undefined),
            ),
        });
        const [elapsed, errors] = yield* Effect.timed(
          Effect.all(
            [
              refusal('hostile.py#f', {omitUnresolved: true}),
              refusal('good.ts#reset', {omitUnresolved: true}).pipe(Effect.provideService(CodeGraphParserPool, busy)),
            ],
            {concurrency: 'unbounded'},
          ),
        );
        for (const {message} of errors)
          expect(message).toContain('the parser did not answer in time. Try again, or cite the file path');
        expect(Duration.toSeconds(elapsed)).toBeLessThan(20);
        yield* Deferred.succeed(free, undefined);
        yield* Deferred.await(returned);
      }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
    60_000,
  );

  effectIt.effect('names a parser that cannot start again, and still saves the file path', () =>
    Effect.gen(function* () {
      const {capture, refusal} = yield* fixture({'a.ts': COUNTER});
      const services = yield* Layer.build(
        codeGraphParserPoolLayer({
          spawnWorker: () => {
            throw ParserWorkerOwnershipUnknown.make({owner: 'state-unknown'});
          },
        }),
      );
      const stopped = Effect.provideService(CodeGraphParserPool, Context.get(services, CodeGraphParserPool));
      expect((yield* refusal('a.ts#reset', {omitUnresolved: true}).pipe(stopped)).message).toBe(
        'Cannot cite a.ts#reset: the parser cannot start again in this process. Start the agent again, or cite the file path a.ts instead.',
      );
      expect(yield* capture(['a.ts']).pipe(stopped)).toHaveLength(1);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('checks a link that the code graph wrote by its text', () =>
    Effect.gen(function* () {
      const {capture, health, write} = yield* fixture({'a.ts': COUNTER});
      const [{id: _id, ...own}] = yield* capture(['a.ts#Counter.increase']);
      const graphLink = createMemoryCodeCitation({
        ...own,
        extractorSet: 'typescript-v9',
        sourceGraphContentId: `cgc_${EffectString.repeat(40)('a')}`,
        target: own.target.kind === 'symbol' ? {...own.target, signatureHash: own.fileContentHash} : own.target,
      });
      yield* write('a.ts', MOVED);
      expect(yield* health([graphLink])).toMatchObject([{observedSpan: {line: 3}, status: 'exact'}]);
      yield* write('a.ts', EffectString.replace('this.total + step', 'step')(COUNTER));
      expect(yield* health([graphLink])).toMatchObject([{status: 'changed'}]);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('gives the answer of the check in excerpts, topic maintenance and corpus health', () =>
    Effect.gen(function* () {
      const {capture, config, fs, git, home, path, repo, scope, write} = yield* fixture({'a.ts': COUNTER});
      yield* git('branch', '--move', '--force', 'main');
      const citations = yield* capture(['a.ts#reset', 'a.ts#other']);
      const [reset, other] = citations;
      const topic = (citation: MemoryCodeCitationV1) =>
        observeTopicMaintenanceEvidence(
          config,
          parseMemoryDocument(
            URI,
            proposeTopicMaintenanceEnrollment(parseMemoryDocument(URI, recordWith([citation]))!, {
              paragraphs: [{role: 'descriptive', support: 'direct', citationIds: [citation.id]}],
            }).content,
          )!,
          repo,
        );
      expect(yield* topic(other)).toMatchObject({outcome: 'unchanged'});
      // One function changed, and the other one is on other lines.
      yield* write('a.ts', `// A new first line.\n${RESET_CHANGED}`);
      yield* git('commit', '--quiet', '-a', '-m', 'Change');

      const excerpt = (citation: MemoryCodeCitationV1) =>
        readContextHealthCitationEvidence(config, scope, citation, {purpose: 'current', symbolSpanOnly: true}).pipe(
          Effect.map(({excerpts}) => excerpts),
        );
      expect(yield* excerpt(reset)).toEqual([]);
      expect(yield* excerpt(other)).toMatchObject([
        {
          content: "export function other(): string {\n  return 'other';\n}",
          endLine: 16,
          startLine: 14,
          supportsCitation: true,
        },
      ]);

      expect(yield* topic(other)).toMatchObject({
        outcome: 'unchanged',
        sources: [{current: {path: 'a.ts', target: {span: {line: 14}}}, status: 'exact'}],
      });
      expect(yield* topic(reset)).toMatchObject({
        sources: [{status: 'changed'}],
      });

      yield* fs.writeFileString(
        config.manifestPath,
        `version: 1\nprojects:\n  - name: canonical\n    path: ${repo}\n    uri: threadnote://resources/repos/canonical\n    seed: []\n`,
      );
      const store = yield* ResourceStore;
      yield* store.write({account: 'local', home, user: 'tester'}, URI, recordWith(citations), {mode: 'create'});
      const {cases} = yield* buildCorpusInventory(config, {callerCwd: repo, scope: {projects: [], teams: []}});
      const cited = EffectArray.filter(cases, item => EffectString.startsWith('citation-')(item.category ?? ''));
      expect(EffectArray.map(cited, item => `${item.category} ${item.citationId}`)).toEqual([
        `citation-changed ${reset.id}`,
      ]);
      expect(yield* fs.exists(path.join(home, 'indexes', 'code-graph', 'repositories'))).toBe(false);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('gives no answer for the links after the total limit of one brief', () =>
    Effect.gen(function* () {
      const {brief, capture, health, write} = yield* fixture({'a.ts': COUNTER});
      const [{id: _id, ...link}] = yield* capture(['a.ts#reset']);
      const target = link.target;
      if (target.kind !== 'symbol') return yield* Effect.die('Expected a function link.');
      const links = EffectArray.makeBy(12, index =>
        createMemoryCodeCitation({
          ...link,
          target: {...target, fragmentHash: {algorithm: 'sha256', value: EffectString.padStart(64, '0')(`${index}`)}},
        }),
      );
      // Each link needs a search of the whole file, and twelve of them are more than one brief can do.
      yield* write('a.ts', `${COUNTER}${EffectString.repeat(130_000)('// A line of the file.\n')}`);
      const reasons = (receipts: readonly ContextBriefCitationValidationReceiptV2[]) =>
        EffectArray.map(receipts, ({reason, status}) => (status === 'unknown' ? reason : status));
      const briefed = reasons(yield* brief(links));
      const changed = EffectArray.filter(briefed, reason => reason === 'changed').length;
      expect(changed).toBeGreaterThan(4);
      expect(changed).toBeLessThan(12);
      expect(briefed).toEqual(EffectArray.makeBy(12, index => (index < changed ? 'changed' : 'citation-limit')));
      // A health check has only the limit of each link.
      expect(new Set(reasons(yield* health(links)))).toEqual(new Set(['changed']));
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('finds the memories of the file for a name, and of a real file with the exact name', () =>
    Effect.gen(function* () {
      const {capture, config, fs, home, path, repo, write} = yield* fixture({
        'a.ts': COUNTER,
        'a#b.ts': 'export const b = 1;\n',
      });
      const store = yield* ResourceStore;
      const save = (name: string, refs: readonly string[]) =>
        Effect.gen(function* () {
          const uri = `threadnote://user/tester/memories/durable/projects/canonical/${name}.md`;
          yield* store.write({account: 'local', home, user: 'tester'}, uri, recordWith(yield* capture(refs), name), {
            mode: 'create',
          });
          return uri;
        });
      const alias = (name: string) => memoryIdentityAlias(`tn_${EffectString.padEnd(32, 'f')(name)}`);
      const inFile = yield* save('a', ['a.ts#reset']);
      const inHash = yield* save('b', ['a#b.ts']);
      yield* loadRecallIndex(config, {forceRefresh: true, includeInactive: false});
      const recalled = (ref: string) =>
        readRecallCodeRefMemories(config, {
          callerCwd: repo,
          codeRefs: [ref],
          eligibility: deriveRecallEligibilityPolicy({explicitProject: 'canonical', originalQuery: 'fixture'}),
          includeInactive: false,
        }).pipe(Effect.map(({uris}) => uris));
      const briefed = (...codeRefs: readonly string[]) =>
        compileContextBrief(config, {
          budgetTokens: 1_500,
          codeRefs,
          mode: 'brief',
          scope: {callerCwd: repo, kind: 'repository', project: 'canonical'},
          task: 'Read the fixture.',
        }).pipe(
          // A brief shows a memory by its identity, and does not name it again by its file address.
          Effect.map(({structuredContent: {durableDecisions, moreDecisions = []}}) =>
            EffectArray.map([...durableDecisions, ...moreDecisions], ({uri}) => uri),
          ),
        );
      const reads = [
        {read: recalled, shown: {inFile, inHash}},
        {read: briefed, shown: {inFile: alias('a'), inHash: alias('b')}},
      ];
      for (const {read, shown} of reads) {
        for (const ref of ['a.ts', 'a.ts#reset', 'a.ts#Counter.increase', 'a.ts#absent'])
          expect(yield* read(ref)).toEqual([shown.inFile]);
        for (const ref of ['a#b.ts', 'a#b.ts#b']) expect(yield* read(ref)).toEqual([shown.inHash]);
      }
      // Both readings of a name in a file that is gone find its memories.
      yield* fs.remove(path.join(repo, 'a.ts'));
      for (const {read, shown} of reads) expect(yield* read('a.ts#reset')).toEqual([shown.inFile]);
      // The path stays within the limit of a brief.
      expect(yield* briefed(...EffectArray.makeBy(8, index => `a.ts#absent${index}`))).toEqual([alias('a')]);
      yield* write('a.ts', COUNTER);
      const long = `${EffectString.repeat(4_096)('a')}#x`;
      const many = `b.ts${EffectString.repeat(9)('#x')}`;
      expect(yield* codeRefPaths(repo, ['#x', '.#x', long, many])).toEqual([
        ['#x'],
        ['.#x'],
        [long],
        [`b.ts${EffectString.repeat(8)('#x')}`, many],
      ]);
      expect(yield* codeRefPaths(repo, ['a.ts#x', 'a#b.ts', 'gone.ts#x', 'plain.ts'])).toEqual([
        ['a.ts'],
        ['a#b.ts'],
        ['gone.ts', 'gone.ts#x'],
        ['plain.ts'],
      ]);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
