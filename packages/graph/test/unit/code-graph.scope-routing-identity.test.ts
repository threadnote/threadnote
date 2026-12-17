import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, Schema} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect, it} from 'vitest';
import {symlinkSync} from 'node:fs';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {
  callerRepositoryProjects,
  resolveCodeGraphScopeRoute,
  memoryProjectLabelNote,
  resolveMemoryGraphProject,
} from '@threadnote/graph/scope/routing';
import {
  assignCodeGraphScopeProjects,
  codeGraphScopeOwners,
  resolveCodeGraphScopeRepository,
  selectCodeGraphScopeProject,
  type CodeGraphScopeEvidence,
  type CodeGraphScopeEvidenceSource,
} from '@threadnote/graph/scope/selection';
import {packagedExampleManifestPath} from '@threadnote/workspace/installation';
import {citationPlatformLayer} from '../helpers/citation-platform.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'scope-routing-identity-'});
  const root = path.join(home, 'repo');
  const git = (cwd: string, args: readonly string[]) => runCommandEffect('git', ['-C', cwd, ...args]);
  const repository = (cwd: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(cwd, {recursive: true});
      yield* git(cwd, ['init', '--quiet', '--initial-branch=main']);
      yield* git(cwd, [
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '--quiet',
        '-m',
        'fixture',
      ]);
    });
  yield* repository(root);
  const manifest = path.join(home, 'manifest.json');
  const configure = (projectPath: string) =>
    fs.writeFileString(
      manifest,
      JSON.stringify({
        version: 1,
        projects: [
          {
            name: 'fixture',
            path: projectPath,
            seed: [],
            uri: 'threadnote://resources/repos/fixture',
          },
        ],
      }),
    );
  return {fs, path, home, root, git, repository, manifest, configure};
});

const observe = (manifest: string, cwd: string) => observeGit(resolveCodeGraphScopeRoute(manifest, cwd, 'fixture'));

const observeGit = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const command = yield* CommandExecutor;
    const discoveries: string[] = [];
    let commands = 0;
    const record = (args: readonly string[]) => {
      commands += 1;
      if (args.includes('--abbrev-ref=loose')) discoveries.push(args[args.indexOf('-C') + 1]);
    };
    const counted = CommandExecutor.of({
      ...command,
      execute: (executable, args, options) => {
        record(args);
        return command.execute(executable, args, options);
      },
      executeBytes:
        command.executeBytes === undefined
          ? undefined
          : (executable, args, options) => {
              record(args);
              return command.executeBytes!(executable, args, options);
            },
    });
    const result = yield* read.pipe(Effect.provideService(CommandExecutor, counted), Effect.result);
    return {result, discoveries, commands};
  });

describe('owners of repository paths', () => {
  const projects = [
    {name: 'alpha', roots: ['services/alpha', 'libs/shared/']},
    {name: 'alpha2', roots: ['services/alpha2']},
    {name: 'nested', roots: ['./services/alpha/nested']},
    {name: 'dot', roots: ['.']},
    {name: 'full', roots: []},
  ];

  it.each([
    ['the root itself', ['services/alpha'], {alpha: ['services/alpha']}, []],
    ['a sibling with the same prefix', ['services/alpha2/a.ts'], {alpha2: ['services/alpha2/a.ts']}, []],
    ['the most specific root', ['services/alpha/nested/a.ts'], {nested: ['services/alpha/nested/a.ts']}, []],
    [
      'several projects',
      ['services/alpha2/a.ts', 'libs/shared/b.ts'],
      {alpha: ['libs/shared/b.ts'], alpha2: ['services/alpha2/a.ts']},
      [],
    ],
    ['no narrower root', ['tools/x.ts', 'services', 'alpha'], {}, ['tools/x.ts', 'services', 'alpha']],
  ] as const)('finds %s', (_name, paths, expected, outside) => {
    const found = codeGraphScopeOwners(projects, paths);
    expect(EffectRecord.fromEntries(EffectArray.map(found.owners, owner => [owner.name, owner.paths]))).toEqual(
      expected,
    );
    expect(found).toMatchObject({outside, wholeRepository: ['dot', 'full']});
  });
});

describe('fresh scope routing identity observations', () => {
  effectIt.layer(citationPlatformLayer)(test => {
    test.effect('tags ambiguous scope without changing its project choices', () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.fs.writeFileString(
          f.manifest,
          JSON.stringify({
            version: 1,
            projects: EffectArray.map(['Alpha', 'Beta'], name => ({
              name,
              path: f.root,
              seed: [],
              uri: `threadnote://resources/repos/${name}`,
              graph: {closure: 'dependencies', roots: [name]},
            })),
          }),
        );
        const result = yield* resolveCodeGraphScopeRoute(f.manifest, f.root).pipe(Effect.result);
        expect(result).toMatchObject({
          _tag: 'Failure',
          failure: {reason: 'ambiguous', projects: [{name: 'Alpha'}, {name: 'Beta'}]},
        });
        if (result._tag === 'Failure') expect(result.failure.message).toContain('threadnote project create');
        // A folder that no scope root contains is reported as outside every scope.
        const outside = f.path.join(f.root, 'Gamma');
        yield* f.fs.makeDirectory(outside);
        const outsideResult = yield* resolveCodeGraphScopeRoute(f.manifest, outside).pipe(Effect.result);
        expect(outsideResult).toMatchObject({_tag: 'Failure', failure: {reason: 'ambiguous'}});
        if (outsideResult._tag === 'Failure') {
          expect(outsideResult.failure.message).toContain('No configured graph scope covers Gamma');
          expect(outsideResult.failure.message).toContain('--root Gamma');
        }
      }).pipe(TestClock.withLive),
    );
    test.effect('lets the first evidence decide, and never chooses one of several projects', () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const configure = (names: readonly string[]) =>
          f.fs.writeFileString(
            f.manifest,
            JSON.stringify({
              version: 1,
              projects: EffectArray.map(names, name => ({
                name,
                path: f.root,
                seed: [],
                uri: `threadnote://resources/repos/${name}`,
                ...(EffectString.startsWith('whole')(name)
                  ? {}
                  : {graph: {roots: [`services/${name}`], closure: 'dependencies'}}),
              })),
            }),
          );
        yield* configure(['alpha', 'beta']);
        const reads: string[] = [];
        const select = (
          tiers: Partial<Record<CodeGraphScopeEvidenceSource, Partial<CodeGraphScopeEvidence>>>,
          input: {readonly cwd?: string; readonly project?: string} = {},
        ) =>
          selectCodeGraphScopeProject({
            manifestPath: f.manifest,
            cwd: input.cwd ?? f.root,
            project: input.project,
            tiers: EffectArray.flatMap(['code-ref', 'task-path', 'text-match'] as const, selectedFrom => {
              const evidence = tiers[selectedFrom];
              return evidence === undefined
                ? []
                : [{selectedFrom, read: () => Effect.sync(() => (reads.push(selectedFrom), {paths: [], ...evidence}))}];
            }),
          });
        const alpha = 'services/alpha/a.ts';

        // A named project, a folder inside one root and a single configured graph need no evidence.
        yield* f.fs.makeDirectory(f.path.join(f.root, 'services/beta'), {recursive: true});
        expect(yield* select({'code-ref': {paths: [alpha]}}, {project: 'beta'})).toEqual({});
        // The read that follows reuses the route of the folder.
        const inside = yield* select({'code-ref': {paths: [alpha]}}, {cwd: f.path.join(f.root, 'services/beta')});
        expect(inside).toMatchObject({route: {state: 'selected', project: {name: 'beta'}}});
        expect(inside.selection).toBeUndefined();
        expect(reads).toEqual([]);

        expect(yield* select({'code-ref': {}, 'task-path': {paths: [alpha]}, 'text-match': {}})).toEqual({
          selection: {project: 'alpha', selectedFrom: 'task-path', path: alpha},
        });
        expect(reads).toEqual(['code-ref', 'task-path']);

        // Strong evidence that resolves to no project stops the search.
        for (const evidence of [{unresolved: ['cgs_1']}, {paths: ['tools/x\u001b.ts']}]) {
          const stopped = yield* select({'code-ref': evidence, 'text-match': {paths: [alpha]}}).pipe(Effect.flip);
          expect(stopped).toMatchObject({reason: 'ambiguous', projects: [{name: 'alpha'}, {name: 'beta'}]});
          expect(stopped).not.toHaveProperty('candidates');
          expect(stopped.message).toContain('No project root contains the code refs: ');
          expect(stopped.message).not.toContain('\u001b');
        }
        expect(reads).not.toContain('text-match');

        const plain = yield* resolveCodeGraphScopeRoute(f.manifest, f.root).pipe(Effect.flip);
        expect(String(yield* select({'code-ref': {}}).pipe(Effect.flip))).toBe(String(plain));
        const unfinished = yield* select({'text-match': {incomplete: 'It did not finish.'}}).pipe(Effect.flip);
        expect(unfinished).toMatchObject({message: `${String(plain.message)}\nIt did not finish.`});

        // A file outside every root stays visible next to the projects to choose from.
        const mixed = {'task-path': {paths: [alpha, 'services/beta/b.ts', 'packages/shared/index.ts', 'tools/new.ts']}};
        expect((yield* select(mixed).pipe(Effect.flip)).message).toContain(
          '- beta: services/beta/b.ts\nOutside the roots of these projects: packages/shared/index.ts, tools/new.ts',
        );

        yield* configure(['alpha', 'beta', 'whole']);
        const several = yield* select({
          'task-path': {
            paths: ['services/beta/b.ts', ...EffectArray.map([1, 2, 3, 4], index => `services/alpha/${index}.ts`)],
          },
        }).pipe(Effect.flip);
        expect(several).toMatchObject({candidates: ['alpha', 'beta', 'whole']});
        expect(several.message).toContain(
          '- alpha: services/alpha/1.ts, services/alpha/2.ts, services/alpha/3.ts and 1 more\n- beta: services/beta/b.ts',
        );
        // The full-repository project is the choice only when no narrower root contains a path.
        expect(yield* select({'code-ref': {paths: ['tools/x.ts', alpha]}})).toMatchObject({
          selection: {project: 'alpha'},
        });
        expect(yield* select({'code-ref': {paths: ['tools/x.ts']}})).toMatchObject({selection: {project: 'whole'}});

        // A memory project name that is no graph project is a label: the folder decides, or nothing does.
        const beta = f.path.join(f.root, 'services/beta');
        expect(yield* resolveMemoryGraphProject(f.manifest, f.root, 'ALPHA')).toEqual({project: 'alpha'});
        expect(yield* resolveMemoryGraphProject(f.manifest, beta, 'repo-label')).toEqual({});
        expect(yield* resolveMemoryGraphProject(f.manifest, f.root, 'repo-label')).toMatchObject({
          choices: [{name: 'alpha'}, {name: 'beta'}, {name: 'whole'}],
        });

        // General routing sends each folder to the only scope, but a file outside it is only in the full graph.
        yield* configure(['alpha', 'whole']);
        expect(yield* resolveMemoryGraphProject(f.manifest, f.root, 'repo-label')).toMatchObject({
          choices: [{name: 'alpha'}, {name: 'whole', roots: []}],
        });
        expect(yield* resolveMemoryGraphProject(f.manifest, f.root, 'whole')).toEqual({project: 'whole'});
        expect(yield* resolveMemoryGraphProject(f.manifest, f.path.join(f.root, 'services/alpha'))).toEqual({});
        expect(yield* resolveCodeGraphScopeRoute(f.manifest, f.root)).toMatchObject({project: {name: 'alpha'}});
        // All full-repository projects share one graph, so only the first is a choice.
        yield* configure(['alpha', 'whole', 'whole-again']);
        expect(yield* resolveMemoryGraphProject(f.manifest, f.root)).toEqual({
          choices: [
            {name: 'alpha', roots: ['services/alpha']},
            {name: 'whole', roots: []},
          ],
        });

        const note = (name: string) => memoryProjectLabelNote(f.manifest, f.root, name);
        expect(yield* note('whloe')).toContain('memory label');
        expect(yield* note('whole')).toBeUndefined();
        const other = f.path.join(f.home, 'other');
        yield* f.repository(other);
        const configureAt = (paths: Readonly<Record<string, string>>) =>
          f.fs.writeFileString(
            f.manifest,
            JSON.stringify({
              version: 1,
              projects: EffectArray.map(EffectRecord.toEntries(paths), ([name, path]) => ({
                name,
                path,
                seed: [],
                uri: `threadnote://resources/repos/${name}`,
              })),
            }),
          );
        yield* configureAt({whole: f.root, elsewhere: other});
        expect(yield* note('elsewhere')).toContain('another repository');
        // Without a configured project here, each name is a label and a note is noise.
        yield* configureAt({elsewhere: other});
        expect(yield* note('whloe')).toBeUndefined();

        for (const only of ['alpha', 'whole']) {
          yield* configure([only]);
          expect(yield* resolveMemoryGraphProject(f.manifest, f.root, 'repo-label')).toEqual({});
        }
      }).pipe(TestClock.withLive),
    );

    test.effect(
      'refuses a graph project without a project list, but not a memory label or a request without a name',
      () =>
        Effect.gen(function* () {
          const f = yield* fixture;
          const folder = f.path.join(f.root, 'services/alpha');
          yield* f.fs.makeDirectory(folder, {recursive: true});
          const create = (name: string, manifest = f.manifest) =>
            `\`threadnote project create --path ${f.root} --manifest ${manifest} ${name}\``;

          const refused = yield* observeGit(resolveCodeGraphScopeRoute(f.manifest, folder, 'alpha'));
          expect(refused).toMatchObject({commands: 0, result: {failure: {_tag: 'CodeGraphScopeRoutingError'}}});
          expect(String(refused.result)).toContain(create('alpha'));
          expect(String(yield* resolveCodeGraphScopeRoute(f.manifest, folder, '-x').pipe(Effect.flip))).toContain(
            create('-- -x'),
          );
          for (const none of [undefined, '', ' '])
            expect(yield* resolveCodeGraphScopeRoute(f.manifest, folder, none)).toEqual({state: 'full'});
          expect(yield* resolveMemoryGraphProject(f.manifest, folder, 'alpha')).toEqual({});

          // The packaged example is not a project list, and no command may write to it.
          const example = yield* packagedExampleManifestPath();
          const home = f.path.join(f.root, 'home');
          const packaged = yield* resolveCodeGraphScopeRoute(
            {agentContextHome: home, manifestPath: example},
            folder,
            'alpha',
          ).pipe(Effect.flip);
          expect(String(packaged)).toContain(create('alpha', f.path.join(home, 'seed-manifest.yaml')));

          yield* f.configure(f.root);
          // A file of the user with the name of the example is a project list.
          const own = f.path.join(f.root, f.path.basename(example));
          yield* f.fs.copyFile(f.manifest, own);
          const owned = yield* resolveCodeGraphScopeRoute(
            {agentContextHome: home, manifestPath: own},
            folder,
            'fixture',
          );
          expect(owned).toMatchObject({state: 'selected', project: {name: 'fixture'}});

          const unknown = yield* resolveCodeGraphScopeRoute(f.manifest, folder, 'two words').pipe(Effect.flip);
          expect(String(unknown)).toContain(create("'two words'"));
          expect(String(unknown)).toContain(`\`threadnote project list --manifest ${f.manifest}\``);
        }).pipe(TestClock.withLive),
    );

    test.effect('spends no Git call on each graph project of other repositories', () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const other = f.path.join(f.home, 'other');
        yield* f.repository(other);
        const names = ['a', 'b', 'c', 'd'];
        yield* f.fs.writeFileString(
          f.manifest,
          JSON.stringify({
            version: 1,
            projects: EffectArray.map(names, name => ({
              graph: {closure: 'dependencies', roots: [name]},
              name,
              path: other,
              seed: [],
              uri: `threadnote://resources/repos/${name}`,
            })),
          }),
        );
        // One call finds the worktree of the caller and one lists its worktrees.
        expect(yield* observeGit(resolveMemoryGraphProject(f.manifest, f.root))).toMatchObject({
          commands: 2,
          result: {success: {}},
        });
        // A repository inside the folder of several projects has no graph of its own, but routing is ambiguous there.
        const nested = f.path.join(other, 'nested');
        yield* f.repository(nested);
        expect(yield* resolveMemoryGraphProject(f.manifest, nested)).toMatchObject({
          choices: EffectArray.map(names, name => ({name})),
        });
      }).pipe(TestClock.withLive),
    );

    test.effect('assigns one project to each path, or names the paths without one', () =>
      Effect.gen(function* () {
        const projects = [
          {name: 'alpha', roots: ['services/alpha']},
          {name: 'inner', roots: ['services/alpha/inner']},
        ];
        const whole = {name: 'whole', roots: []};
        const alpha = {path: 'services/alpha/a.ts'};
        const tools = {path: 'tools/x.ts'};
        expect(
          yield* assignCodeGraphScopeProjects(
            [...projects, whole],
            [tools, {path: 'services/alpha/inner/i.ts'}, alpha],
            'code-ref',
          ),
        ).toEqual(['whole', 'inner', 'alpha']);
        // A graph that has the file as a dependency counts only when no root contains the file.
        expect(
          yield* assignCodeGraphScopeProjects(
            projects,
            [
              {...tools, holders: ['inner']},
              {...alpha, holders: ['inner']},
            ],
            'code-ref',
          ),
        ).toEqual(['inner', 'alpha']);
        const outside = yield* assignCodeGraphScopeProjects(projects, [alpha, tools], 'code-ref').pipe(Effect.flip);
        expect(outside.message).toContain('No project root contains the code refs: tools/x.ts.');
        const several = yield* assignCodeGraphScopeProjects(
          projects,
          [{...tools, holders: ['alpha', 'inner']}],
          'code-ref',
        ).pipe(Effect.flip);
        expect(several).toMatchObject({candidates: ['alpha', 'inner'], reason: 'ambiguous'});
      }),
    );

    test.effect('lists the projects of one repository with one Git call, whatever else the manifest holds', () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const linked = f.path.join(f.home, 'linked');
        yield* f.git(f.root, ['worktree', 'add', '--quiet', '--detach', linked]);
        const link = f.path.join(f.home, 'link');
        symlinkSync(f.root, link);
        const nested = f.path.join(f.root, 'vendor/nested');
        const elsewhere = f.path.join(f.home, 'elsewhere');
        for (const repository of [nested, elsewhere]) yield* f.repository(repository);
        const projects = {
          main: f.root,
          link,
          linked,
          folder: f.path.join(f.root, 'vendor'),
          nested,
          elsewhere,
          missing: f.path.join(f.root, 'missing'),
        };
        yield* f.fs.writeFileString(
          f.manifest,
          JSON.stringify({
            version: 1,
            projects: EffectArray.map(EffectRecord.toEntries(projects), ([name, path]) => ({
              name,
              path,
              seed: [],
              uri: `threadnote://resources/repos/${name}`,
            })),
          }),
        );
        for (const root of [f.root, linked])
          expect(yield* observeGit(callerRepositoryProjects(f.manifest, root))).toMatchObject({
            commands: 1,
            result: {success: ['main', 'link', 'linked', 'folder']},
          });
      }).pipe(TestClock.withLive),
    );

    test.effect('reads absolute and caller-relative spellings as repository paths', () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const tools = f.path.join(f.root, 'tools');
        yield* f.fs.makeDirectory(tools);
        const link = f.path.join(f.home, 'link');
        symlinkSync(f.root, link);
        const {relative} = yield* resolveCodeGraphScopeRepository(f.path.join(link, 'tools'));
        const real = f.path.join(yield* f.fs.realPath(f.root), 'a.ts');
        expect(
          EffectArray.map(['../client/a.ts', './b.ts', 'client/a.ts', f.path.join(link, 'a.ts'), real], relative),
        ).toEqual(['client/a.ts', 'tools/b.ts', 'client/a.ts', 'a.ts', 'a.ts']);
        expect(EffectArray.map(['../../a.ts', '/other/a.ts', '', '.', '..'], relative)).toEqual([
          undefined,
          undefined,
          undefined,
          'tools',
          undefined,
        ]);
      }).pipe(TestClock.withLive),
    );

    test.effect('offers the full-repository project next to ambiguous scopes', () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.fs.writeFileString(
          f.manifest,
          JSON.stringify({
            version: 1,
            projects: [
              ...EffectArray.map(['Alpha', 'Beta'], name => ({
                name,
                path: f.root,
                seed: [],
                uri: `threadnote://resources/repos/${name}`,
                graph: {closure: 'dependencies', roots: [name]},
              })),
              {name: 'Whole', path: f.root, seed: [], uri: 'threadnote://resources/repos/whole'},
              {name: 'Elsewhere', path: f.home, seed: [], uri: 'threadnote://resources/repos/elsewhere'},
            ],
          }),
        );
        const result = yield* resolveCodeGraphScopeRoute(f.manifest, f.root).pipe(Effect.result);
        expect(result).toMatchObject({
          _tag: 'Failure',
          failure: {
            reason: 'ambiguous',
            projects: [
              {name: 'Alpha', roots: ['Alpha']},
              {name: 'Beta', roots: ['Beta']},
              {name: 'Whole', roots: []},
            ],
          },
        });
        if (result._tag === 'Failure') {
          expect(result.failure.message).toContain('- Whole: full repository');
          expect(result.failure.message).not.toContain('project create');
        }
      }).pipe(TestClock.withLive),
    );
    test.effect('obtains one fresh identity for identical caller and project paths on every invocation', () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.configure(f.root);
        const first = yield* observe(f.manifest, f.root);
        expect(first.result).toMatchObject({_tag: 'Success', success: {state: 'selected'}});
        expect(first.discoveries).toEqual([f.root]);
        expect(first.commands).toBe(3);
        yield* f.fs.rename(f.path.join(f.root, '.git'), f.path.join(f.home, 'saved-git'));
        const unavailable = yield* observe(f.manifest, f.root);
        expect(unavailable.result._tag).toBe('Failure');
        expect(unavailable.discoveries).toEqual([f.root]);
      }).pipe(TestClock.withLive),
    );

    test.effect.prop(
      'matches an independent checkout model and freshly reads each distinct existing path string',
      {
        relation: Schema.Literals(['same', 'subdirectory', 'nested-repository', 'foreign-repository']),
        suffix: Schema.Int.check(Schema.isBetween({minimum: 1, maximum: 9999})),
        ignoreCase: Schema.Boolean,
      },
      ({relation, suffix, ignoreCase}) =>
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* f.git(f.root, ['config', 'core.ignorecase', String(ignoreCase)]);
          const project =
            relation === 'same'
              ? f.root
              : relation === 'foreign-repository'
                ? f.path.join(f.home, `foreign-${suffix}`)
                : f.path.join(f.root, `child-${suffix}`);
          if (relation === 'subdirectory') yield* f.fs.makeDirectory(project);
          if (relation === 'nested-repository' || relation === 'foreign-repository') yield* f.repository(project);
          yield* f.configure(project);
          const expected = relation === 'same' || relation === 'subdirectory';
          for (let invocation = 0; invocation < 2; invocation++) {
            const actual = yield* observe(f.manifest, f.root);
            expect(actual.result._tag).toBe(expected ? 'Success' : 'Failure');
            expect(actual.discoveries.slice().sort()).toEqual([...new Set([f.root, project])].sort());
            expect(actual.commands).toBe(relation === 'same' ? 3 : 6);
          }
        }).pipe(TestClock.withLive),
      {arbitrary: {runs: 16, seed: 411079}},
    );

    test.effect('keeps an unavailable distinct project root fail-closed', () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const missing = f.path.join(f.home, 'missing');
        yield* f.configure(missing);
        const actual = yield* observe(f.manifest, f.root);
        expect(actual.result._tag).toBe('Failure');
        expect(actual.discoveries.slice().sort()).toEqual([f.root, missing].sort());
      }).pipe(TestClock.withLive),
    );

    test.effect('independently observes linked worktrees and different symlink spellings', () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const linked = f.path.join(f.home, 'linked');
        yield* f.git(f.root, ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
        const alias = f.path.join(f.home, 'alias');
        yield* Effect.sync(() => symlinkSync(f.root, alias, 'junction'));
        for (const project of [linked, alias]) {
          yield* f.configure(project);
          const actual = yield* observe(f.manifest, f.root);
          expect(actual.result._tag).toBe('Success');
          expect(actual.discoveries.slice().sort()).toEqual([f.root, project].sort());
        }
      }).pipe(TestClock.withLive),
    );

    test.effect('independently observes symlink/.. strings using native Git locality', () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const target = f.path.join(f.home, 'other', 'target');
        yield* f.fs.makeDirectory(target, {recursive: true});
        yield* f.repository(f.path.join(f.home, 'other', 'repo'));
        const alias = f.path.join(f.home, 'alias');
        yield* Effect.sync(() => symlinkSync(target, alias, 'junction'));
        const project = `${alias}/../repo`;
        expect(f.path.resolve(project)).toBe(f.root);
        // Junction/.. lookup differs by platform; Git supplies the independent
        // locality oracle while both original path strings must still be read.
        const [callerGit, projectGit] = yield* Effect.all([
          f.git(f.root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
          f.git(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
        ]);
        const sameCheckout = EffectString.trim(callerGit.stdout) === EffectString.trim(projectGit.stdout);
        yield* f.configure(project);
        const actual = yield* observe(f.manifest, f.root);
        expect(actual.result._tag).toBe(sameCheckout ? 'Success' : 'Failure');
        expect(actual.discoveries.slice().sort()).toEqual([f.root, project].sort());
      }).pipe(TestClock.withLive),
    );
  });
});
