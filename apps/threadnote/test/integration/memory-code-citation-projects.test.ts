import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {it as effectIt} from '@effect/vitest';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {
  captureMemoryCodeCitations,
  captureMemoryCodeCitationsWithProjects,
  graphIndexCommand,
  isMemoryCodeCitationGraphPreparationCommand,
  MEMORY_CODE_CITATION_GRAPH_PREPARATION_COMMAND,
  renderMemoryCodeCitationOrigin,
  withLocalMemoryCodeCitations,
} from '@threadnote/context/citation/capture';
import {validateContextBriefMemoryCitations} from '@threadnote/context/citation_validation';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {MEMORY_SCHEMA_VERSION, type MemoryCodeCitationV1} from '@threadnote/memory/code/citation';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {CommandExecutor} from '@threadnote/platform/command';
import {ResourceStore} from '@threadnote/store/resource-store';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  finalizeDeferredCodeAnchors,
  listDeferredCodeAnchorIntents,
  stageDeferredCodeAnchorIntent,
} from '../../src/memory/deferred/code_anchor.js';
import {previewTopicEnrollment} from '../../src/memory/maintenance/topic_enrollment.js';
import {verifyDeferredCodeAnchorProjectScope} from '../../src/memory/deferred/code_anchor_scope.js';
import {workflowGraphProjectHint} from '../../src/workflow_memory/graph_scope.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const LABEL = 'repository-label';
const A = 'apps/a/index.ts';
const B = 'apps/b/index.ts';

/** One repository with a file outside `apps`, and no graph yet. `whole` is a full-repository project. */
const makeFixture = Effect.fn('test.citationProjectsFixture')(function* (names: readonly string[] = ['a', 'b']) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const command = yield* CommandExecutor;
  const indexer = yield* CodeGraphIndexer;
  const temporary = (prefix: string) =>
    fs.makeTempDirectoryScoped({prefix}).pipe(Effect.flatMap(folder => fs.realPath(folder)));
  const root = yield* temporary('threadnote-citation-projects-');
  const home = yield* temporary('threadnote-citation-projects-home-');
  const files = {
    'package.json': JSON.stringify({private: true, workspaces: ['apps/*']}),
    'apps/a/package.json': JSON.stringify({name: '@fixture/a'}),
    'apps/b/package.json': JSON.stringify({name: '@fixture/b'}),
    [A]: "export const valueA = 'a';\n",
    [B]: "export const valueB = 'b';\n",
    'tools/x.ts': 'export const tool = 1;\n',
  };
  for (const [relative, body] of EffectRecord.toEntries(files)) {
    yield* fs.makeDirectory(path.dirname(path.join(root, relative)), {recursive: true});
    yield* fs.writeFileString(path.join(root, relative), body);
  }
  const git = (...args: string[]) => command.execute('git', ['-C', root, ...args]);
  yield* git('init', '-q');
  yield* git('add', '.');
  yield* git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture');
  const projects = EffectArray.map(names, name => ({
    ...(name === 'whole' ? {} : {graph: {closure: 'dependencies' as const, roots: [`apps/${name}`]}}),
    name,
    path: root,
    seed: [],
    uri: `threadnote://resources/repos/${name}`,
  }));
  const manifestPath = path.join(home, 'seed-manifest.yaml');
  yield* fs.writeFileString(manifestPath, JSON.stringify({projects, version: 1}));
  const index = Effect.forEach(projects, project =>
    indexer.index({cwd: root, ensureVectors: false, project, threadnoteHome: home}),
  );
  const config = {account: 'test', agentContextHome: home, agentId: 'test', manifestPath, user: 'test'};
  return {config, folder: (name: string) => path.join(root, 'apps', name), index, root};
});

const validateCitations = (
  config: RuntimeConfig,
  callerCwd: string,
  citations: readonly MemoryCodeCitationV1[],
  project?: string,
) =>
  validateContextBriefMemoryCitations(
    config,
    {callerCwd, kind: 'repository', ...(project === undefined ? {} : {project})},
    [
      {
        citationErrorCount: 0,
        codeCitations: citations,
        excerpt: '',
        kind: 'durable',
        rank: 1,
        uri: 'threadnote://user/test/memories/durable/projects/x/y.md',
      },
    ],
  ).pipe(
    Effect.map(validations =>
      EffectArray.flatMap(validations, ({receipts}) => EffectArray.map(receipts, receipt => receipt.status)),
    ),
  );

describe('citations in a repository with several graph projects', () => {
  effectIt.effect(
    'routes a memory label by folder, then by file, and validates from every folder',
    () =>
      Effect.gen(function* () {
        const {config, folder, index, root} = yield* makeFixture();
        yield* index;
        const capture = (
          refs: readonly string[],
          input: {readonly callerCwd?: string; readonly project?: string} = {},
        ) => captureMemoryCodeCitationsWithProjects(config, {callerCwd: root, project: LABEL, refs, ...input});

        const both = yield* capture([B, A]);
        expect(EffectArray.map(both.citations, citation => citation.path)).toEqual([B, A]);
        expect(both.projects).toEqual([
          {paths: [A], project: 'a'},
          {paths: [B], project: 'b'},
        ]);
        expect((yield* capture([A], {callerCwd: folder('a')})).projects).toEqual([{paths: [A], project: 'a'}]);

        // The path of a symbol comes from the ready graphs.
        const found = yield* (yield* CodeGraphQueryService).inspect({
          cwd: root,
          manifestPath: config.manifestPath,
          operation: 'query',
          project: 'b',
          query: 'valueB',
          refresh: false,
          requestMaintenance: false,
          strictFreshness: false,
          threadnoteHome: config.agentContextHome,
        });
        const symbols = EffectArray.filter(found.nodes, node => node.name === 'valueB').slice(0, 1);
        const symbol = yield* capture(EffectArray.map(symbols, node => node.id));
        expect(symbol).toMatchObject({citations: [{target: {kind: 'symbol'}}], projects: [{paths: [B], project: 'b'}]});
        expect(yield* capture([`cgs_${EffectString.repeat(32)('0')}`]).pipe(Effect.flip)).toMatchObject({
          failureCode: 'code-reference-unresolved',
        });

        // A selected project or folder is never widened to the project of the file.
        for (const input of [{project: 'b'}, {callerCwd: folder('b')}])
          expect(yield* capture([A], input).pipe(Effect.flip)).toMatchObject({failureCode: 'outside-project-graph'});
        const fenced = yield* captureMemoryCodeCitations(config, {
          callerCwd: root,
          expectedProjectScope: {kind: 'selected-project', project: 'a'},
          project: LABEL,
          refs: [A],
        }).pipe(Effect.flip);
        expect(fenced.message).toContain('Graph scope is ambiguous');
        for (const refused of [
          capture([A, 'tools/x.ts']).pipe(Effect.asVoid),
          withLocalMemoryCodeCitations(config, {callerCwd: root, refs: [A, B]}, () => Effect.void),
        ])
          expect(yield* Effect.flip(refused)).toMatchObject({failureCode: 'outside-project-graph'});

        const validate = (callerCwd: string, project: string | undefined, citations = both.citations) =>
          validateCitations(config, callerCwd, citations, project);
        for (const cwd of [root, folder('a'), folder('b')])
          for (const project of [LABEL, undefined]) expect(yield* validate(cwd, project)).toEqual(['exact', 'exact']);
        expect(yield* validate(root, 'b')).toEqual(['exact', 'unknown']);
        // Without the recorded snapshot, the project whose roots contain the path validates the citation.
        const forgotten = EffectArray.map(both.citations, citation => ({...citation, sourceSnapshotId: 'cgsn_gone'}));
        expect(yield* validate(folder('a'), LABEL, forgotten)).toEqual(['exact', 'exact']);
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: 120_000},
  );

  effectIt.effect(
    'uses a full-repository project for files outside the only scope',
    () =>
      Effect.gen(function* () {
        const {config, folder, index, root} = yield* makeFixture(['a', 'whole']);
        yield* index;
        const capture = (refs: readonly string[], project: string, callerCwd = root) =>
          captureMemoryCodeCitationsWithProjects(config, {callerCwd, project, refs});

        const both = yield* capture([A, 'tools/x.ts'], LABEL);
        expect(both.projects).toEqual([
          {paths: [A], project: 'a'},
          {paths: ['tools/x.ts'], project: 'whole'},
        ]);
        expect(yield* capture(['tools/x.ts'], LABEL, folder('a')).pipe(Effect.flip)).toMatchObject({
          failureCode: 'outside-project-graph',
        });
        // A real project name is used for each file that its graph has, and is no label.
        const whole = yield* capture([A, 'tools/x.ts'], 'whole');
        expect(whole.projects).toEqual([{paths: [A, 'tools/x.ts'], project: 'whole'}]);
        expect(whole.labelNote).toBeUndefined();
        expect(yield* capture(['tools/x.ts'], 'a').pipe(Effect.flip)).toMatchObject({
          failureCode: 'outside-project-graph',
        });
        for (const {citations} of [both, whole])
          for (const cwd of [root, folder('a')])
            for (const project of [LABEL, undefined])
              expect(yield* validateCitations(config, cwd, citations, project)).toEqual(['exact', 'exact']);
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: 120_000},
  );

  effectIt.effect(
    'reports a name that is only a label, so a misspelled project is visible',
    () =>
      Effect.gen(function* () {
        const {config, index, root} = yield* makeFixture(['whole']);
        yield* index;
        const line = (project?: string) =>
          captureMemoryCodeCitationsWithProjects(config, {
            callerCwd: root,
            ...(project === undefined ? {} : {project}),
            refs: [A],
          }).pipe(Effect.map(renderMemoryCodeCitationOrigin));
        expect(yield* line('whloe')).toContain('"whloe"');
        expect(yield* line('whole')).not.toContain('"');
        expect(yield* line()).toBeUndefined();
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: 120_000},
  );

  effectIt.effect(
    'enrolls a topic only with the project of the request or the folder, not of the cited files',
    () =>
      Effect.gen(function* () {
        const {config, folder, index, root} = yield* makeFixture();
        yield* index;
        const store = yield* ResourceStore;
        const preview = Effect.fn('test.previewEnrollment')(function* (topic: string, refs: readonly string[]) {
          const codeCitations = yield* captureMemoryCodeCitations(config, {callerCwd: root, project: LABEL, refs});
          const uri = `threadnote://user/test/memories/durable/projects/${LABEL}/${topic}.md`;
          const content = formatMemoryDocument(
            'MEMORY',
            {
              authority: 'user_approved',
              codeCitations,
              kind: 'durable',
              memoryId: `tn_${topic}`,
              owner: 'reviewer',
              project: LABEL,
              schemaVersion: MEMORY_SCHEMA_VERSION,
              sourceAgentClient: 'test',
              status: 'active',
              timestamp: '2026-01-01T00:00:00.000Z',
              topic,
              trust: 'approved',
              workspaceScope: '.',
            },
            'Both applications export one value.',
          );
          yield* store.write({account: 'test', home: config.agentContextHome, user: 'test'}, uri, content, {
            mode: 'create',
          });
          const citationIds = EffectArray.map(codeCitations, citation => citation.id);
          return yield* Effect.forEach([{}, {project: LABEL}, {project: 'b'}, {project: 'a'}], selection =>
            previewTopicEnrollment(config, {
              callerCwd: folder('b'),
              input: {additionalDependencies: [], paragraphs: [{citationIds, role: 'descriptive', support: 'direct'}]},
              uri,
              ...selection,
            }).pipe(Effect.map(result => result.status)),
          );
        });
        expect(yield* preview('both', [A, B])).toEqual(['conflict', 'conflict', 'conflict', 'conflict']);
        expect(yield* preview('single', [B])).toEqual(['preview', 'preview', 'preview', 'conflict']);
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: 120_000},
  );

  effectIt.effect('keeps the citations of a labelled run in the project of its route', () =>
    Effect.gen(function* () {
      const {config, root} = yield* makeFixture(['a', 'whole']);
      expect(yield* workflowGraphProjectHint(config, {project: LABEL, repo: root})).toBe('a');
      expect(yield* workflowGraphProjectHint(config, {project: 'whole', repo: root})).toBe('whole');
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect(
    'defers the citations of one project, and refuses several projects that are not ready',
    () =>
      Effect.gen(function* () {
        const {config, index, root} = yield* makeFixture();
        const block = (refs: readonly string[]) =>
          captureMemoryCodeCitations(config, {callerCwd: root, project: LABEL, refs}).pipe(Effect.flip);
        const several = yield* block([A, B]);
        expect(several.recovery).toBeUndefined();
        expect(several.labelNote).toContain(LABEL);
        expect(several.message).toContain(several.labelNote);
        expect(several.message).toContain(`${graphIndexCommand('a')}\n${graphIndexCommand('b')}`);

        const blocked = yield* block([B]);
        expect(blocked).toMatchObject({recovery: {preparation: {command: graphIndexCommand('b')}}});
        const store = yield* ResourceStore;
        const metadata = {
          kind: 'durable' as const,
          memoryId: 'tn_0123456789abcdef0123456789abcdef',
          project: LABEL,
          schemaVersion: MEMORY_SCHEMA_VERSION,
          sourceAgentClient: 'test',
          status: 'active' as const,
          timestamp: '2026-01-01T00:00:00.000Z',
          topic: 'deferred',
          visibility: 'personal' as const,
        };
        const memoryContent = formatMemoryDocument('MEMORY', metadata, 'Deferred fact.');
        const memoryUri = `threadnote://user/test/memories/durable/projects/${LABEL}/deferred.md`;
        yield* store.write({account: 'test', home: config.agentContextHome, user: 'test'}, memoryUri, memoryContent, {
          mode: 'create',
        });
        yield* stageDeferredCodeAnchorIntent(config, {
          memoryContent,
          memoryMetadata: metadata,
          memoryUri,
          request: {callerCwd: root, codeRefs: [B], project: LABEL, recovery: blocked.recovery},
        });
        const [stored] = yield* listDeferredCodeAnchorIntents(config);
        expect(stored).toMatchObject({kind: 'valid', intent: {project: 'b'}});

        yield* index;
        expect((yield* finalizeDeferredCodeAnchors(config, {})).items).toMatchObject([
          {citationCount: 1, graphProjects: ['b'], state: 'finalized'},
        ]);
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: 120_000},
  );

  effectIt.effect(
    'keeps a save of the full repository valid after the project list is removed',
    () =>
      Effect.gen(function* () {
        const {config, index, root} = yield* makeFixture(['whole']);
        yield* index;
        yield* (yield* FileSystem.FileSystem).remove(config.manifestPath);
        yield* verifyDeferredCodeAnchorProjectScope(config, {
          callerCwd: root,
          project: 'whole',
          projectScope: {kind: 'full'},
        });
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: 120_000},
  );

  effectIt('accepts only its own preparation commands in a stored recovery, with and without a project', () => {
    const base = MEMORY_CODE_CITATION_GRAPH_PREPARATION_COMMAND;
    for (const command of [base, graphIndexCommand('b'), graphIndexCommand("it's a && b")])
      expect(isMemoryCodeCitationGraphPreparationCommand(command)).toBe(true);
    for (const command of [`${base} && rm -rf x`, `${base} --project a; x`, `${base} --project`, `${base}\n`, ''])
      expect(isMemoryCodeCitationGraphPreparationCommand(command)).toBe(false);
  });
});
