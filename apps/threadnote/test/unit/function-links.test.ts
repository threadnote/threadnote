import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Option, Path, Schema} from 'effect';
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
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import {proposeTopicMaintenanceEnrollment} from '@threadnote/memory/topic-maintenance';
import {ResourceStore} from '@threadnote/store/resource-store';
import {observeTopicMaintenanceEvidence} from '@threadnote/context/topic_maintenance';
import {codeRefPaths} from '@threadnote/context/citation/declaration';
import {deriveRecallEligibilityPolicy} from '@threadnote/recall/eligibility';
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
        ['signature.dart#main', 'its body cannot be read'],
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
      yield* captureMemoryCodeCitations(config, paths).pipe(Effect.flip);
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
      const {capture, config, home, repo} = yield* fixture({'a.ts': COUNTER, 'a#b.ts': 'export const b = 1;\n'});
      const store = yield* ResourceStore;
      const save = (name: string, refs: readonly string[]) =>
        Effect.gen(function* () {
          const uri = `threadnote://user/tester/memories/durable/projects/canonical/${name}.md`;
          yield* store.write({account: 'local', home, user: 'tester'}, uri, recordWith(yield* capture(refs), name), {
            mode: 'create',
          });
          return uri;
        });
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
      const briefed = (ref: string) =>
        compileContextBrief(config, {
          budgetTokens: 1_500,
          codeRefs: [ref],
          mode: 'brief',
          scope: {callerCwd: repo, kind: 'repository', project: 'canonical'},
          task: 'Read the fixture.',
        }).pipe(
          Effect.map(({structuredContent}) =>
            EffectArray.filter([inFile, inHash], uri => EffectString.includes(uri)(JSON.stringify(structuredContent))),
          ),
        );
      for (const read of [recalled, briefed]) {
        for (const ref of ['a.ts', 'a.ts#reset', 'a.ts#Counter.increase', 'a.ts#absent'])
          expect(yield* read(ref)).toEqual([inFile]);
        for (const ref of ['a#b.ts', 'a#b.ts#b']) expect(yield* read(ref)).toEqual([inHash]);
      }
      expect(yield* codeRefPaths(repo, ['a.ts#x', 'a#b.ts', 'gone.ts#x', 'plain.ts'])).toEqual([
        ['a.ts'],
        ['a#b.ts'],
        ['gone.ts#x', 'gone.ts'],
        ['plain.ts'],
      ]);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
