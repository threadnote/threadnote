import {it} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {runCommandEffect} from '@threadnote/platform/command';
import {makeReadDeadline} from '@threadnote/platform/read_deadline';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {packagedExampleManifestPath} from '@threadnote/workspace/installation';
import {compileContextBrief, compileContextBriefNavigation} from '../../src/context_brief/index.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {selectContextBriefProject} from '../../src/context_brief/project_selection.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

describe('graph project of a context brief at a monorepo root', () => {
  it.effect(
    'selects from code refs, real task paths and text matches, and not from prose',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-brief-project-'});
        const repo = path.join(home, 'repo');
        const write = (file: string, content: string) =>
          fs
            .makeDirectory(path.dirname(path.join(repo, file)), {recursive: true})
            .pipe(Effect.andThen(fs.writeFileString(path.join(repo, file), content)));
        const git = (args: readonly string[]) => runCommandEffect('git', ['-C', repo, ...args]);
        yield* write('client/a.ts', 'export const renderInvoiceTotal = 1;\n');
        yield* write('server/b.ts', 'export const b = 1;\n');
        yield* write('server/gone.ts', 'export const gone = 1;\n');
        yield* git(['init', '-q', '--initial-branch=main']);
        yield* git(['add', '.']);
        const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
        yield* git([...identity, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base']);
        yield* fs.remove(path.join(repo, 'server/gone.ts'));
        const manifestPath = path.join(home, 'manifest.yaml');
        // YAML reads JSON.
        yield* fs.writeFileString(
          manifestPath,
          JSON.stringify({
            version: 1,
            projects: EffectArray.map(['client', 'server'], name => ({
              name,
              path: repo,
              seed: [],
              uri: `threadnote://resources/repos/${name}`,
              graph: {roots: [name], closure: 'dependencies'},
            })),
          }),
        );
        const select = (
          task: string,
          options: {
            readonly codeRefs?: readonly string[];
            readonly textMatches?: boolean;
            readonly milliseconds?: number;
          } = {},
        ) =>
          Effect.gen(function* () {
            const readDeadline = yield* makeReadDeadline(options.milliseconds ?? 30_000);
            return yield* selectContextBriefProject(
              {manifestPath},
              {scope: {kind: 'repository', callerCwd: repo}, codeRefs: options.codeRefs ?? [], task},
              {
                deadlines: {readDeadline, maximumDeadline: readDeadline},
                textMatches: options.textMatches ?? true,
              },
            );
          });

        expect(yield* select('compare with client/a.ts', {codeRefs: ['server/b.ts#b']})).toMatchObject({
          selection: {project: 'server', selectedFrom: 'code-ref', path: 'server/b.ts'},
          lexical: undefined,
        });
        const node = yield* select('change client/a.ts', {codeRefs: ['cgs_unknown']}).pipe(Effect.flip);
        expect(String(node)).toContain('No project root contains the code refs: cgs_unknown.');

        // The deleted file is in the diff; the prose names no file.
        expect(yield* select('Restore server/gone.ts')).toMatchObject({
          selection: {project: 'server', selectedFrom: 'task-path'},
        });
        const prose = yield* select('Fix client/server handshake timeout').pipe(Effect.flip);
        expect(String(prose)).toContain('Graph scope is ambiguous for this cwd');

        // The finished search goes to the brief, so it runs once.
        const task = 'Round renderInvoiceTotal before display';
        expect(yield* select(task)).toMatchObject({
          selection: {project: 'client', selectedFrom: 'text-match', path: 'client/a.ts'},
          lexical: {hits: [{path: 'client/a.ts'}]},
        });
        const withoutText = yield* select(task, {textMatches: false}).pipe(Effect.flip);
        expect(String(withoutText)).not.toContain('text search');
        const expired = yield* select(task, {milliseconds: 0}).pipe(Effect.flip);
        expect(String(expired)).toContain('The text search for the task did not finish');
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    120_000,
  );

  it.effect(
    'reads the full graph for a memory label when no project list exists',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // A long path pushes the follow-ups out of the brief, so do not use the temporary folder of a Bazel sandbox.
        const temporary = fs
          .makeTempDirectoryScoped({directory: '/tmp', prefix: 'tn-brief-label-'})
          .pipe(Effect.flatMap(folder => fs.realPath(folder)));
        const repo = yield* temporary;
        const home = yield* temporary;
        const git = (args: readonly string[]) => runCommandEffect('git', ['-C', repo, ...args]);
        yield* fs.writeFileString(path.join(repo, 'a.ts'), 'export function renderInvoiceTotal() { return 1; }\n');
        yield* git(['init', '-q', '--initial-branch=main']);
        yield* git(['add', '.']);
        const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
        yield* git([...identity, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base']);

        // The packaged example has a project with this name, but it is not a project list of the user.
        const label = 'example-service';
        const example = yield* packagedExampleManifestPath();
        const base = {account: 'test', agentContextHome: home, agentId: 'test', user: 'test'};
        const request = (project?: string) => ({
          responseFormat: 'dual' as const,
          scope: {kind: 'repository' as const, callerCwd: repo, ...(project === undefined ? {} : {project})},
          task: 'Change renderInvoiceTotal',
        });
        const withoutList = [path.join(home, 'seed-manifest.yaml'), example];

        // Without a ready graph the brief recommends an index command and a status query.
        for (const manifestPath of withoutList) {
          const {text} = yield* compileContextBrief({...base, manifestPath}, request(label));
          expect(text).toContain('threadnote graph index');
          expect(text).not.toContain('--project');
        }

        yield* (yield* CodeGraphIndexer).index({cwd: repo, ensureVectors: false, threadnoteHome: home});
        const query = yield* CodeGraphQueryService;
        for (const manifestPath of withoutList) {
          const config = {...base, manifestPath};
          const unnamed = (yield* compileContextBrief(config, request())).structuredContent;
          const brief = (yield* compileContextBrief(config, request(label))).structuredContent;
          expect(brief.graph.cards).not.toHaveLength(0);
          expect(brief.graph).toEqual(unnamed.graph);
          expect(brief.evidenceState).toBe(unnamed.evidenceState);

          const recommended = EffectArray.flatMap(brief.recommendedFollowUps, followUp =>
            followUp.tool === 'inspect_code_graph' ? [followUp.arguments] : [],
          )[0];
          expect(recommended).not.toHaveProperty('project');
          const nodeId = brief.graph.cards[0].ref;
          expect(recommended).toMatchObject({callerCwd: repo, nodeId, operation: 'node'});
          const read = {cwd: repo, manifestPath, nodeId, operation: 'node' as const, threadnoteHome: home};
          expect((yield* query.inspect(read)).nodes).not.toHaveLength(0);
          const direct = yield* query.inspect({...read, project: label}).pipe(Effect.flip);
          expect(String(direct)).toContain('no project list exists');

          const navigate = yield* compileContextBriefNavigation(config, {...request(label), mode: 'navigate'});
          expect(navigate.text).toContain('implementation: supported');
        }

        // A list that cannot be checked fails only the graph read.
        const loop = path.join(home, 'loop.yaml');
        yield* fs.symlink(loop, loop);
        const {structuredContent, text} = yield* compileContextBrief({...base, manifestPath: loop}, request(label));
        expect(structuredContent.coverage.gaps).toContain('graph-repository-read-failed');
        expect(text).toContain('"path":"a.ts"');
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    120_000,
  );
});
