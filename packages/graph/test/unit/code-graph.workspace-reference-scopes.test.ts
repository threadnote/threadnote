import {Array as EffectArray, Option as EffectOption, Predicate} from 'effect';
import {describe, expect, it} from 'vitest';
import * as FC from 'fast-check';
import {enrichPersistedTypeScriptReexports} from '@threadnote/graph/indexer/resolution_candidate_closure';
import {createWorkspaceAttributor} from '@threadnote/graph/workspace';
import type {CodeGraphWorkspace, CodeGraphWorkspaceProject} from '@threadnote/graph/languages/types';
import type {
  CodeGraphEdge,
  CodeGraphFileFacts,
  CodeGraphReference,
  CodeGraphRelativeTarget,
} from '@threadnote/graph/types';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

function project(id: string, root: string, dependencies: readonly string[] = []): CodeGraphWorkspaceProject {
  return {
    id,
    root,
    dependencies,
    buildSystem: 'node',
    dependencyDetails: [],
    diagnostics: [],
    kind: 'package',
    languages: ['typescript'],
    name: id,
    provenance: 'declared',
    resolutionDomain: 'typescript',
    sourceRoots: [root],
    workspaceId: 'workspace',
    workspaceRoots: [''],
  };
}

function attribute(
  projects: readonly CodeGraphWorkspaceProject[],
  lookupTiers: readonly (readonly string[])[],
  path = 'app/main.ts',
  relativeTargets?: readonly (string | CodeGraphRelativeTarget)[],
) {
  return attributeReference(projects, lookupTiers, path, relativeTargets).lookupTiers;
}

function attributeReference(
  projects: readonly CodeGraphWorkspaceProject[],
  lookupTiers: readonly (readonly string[])[],
  path: string,
  relativeTargets?: readonly (string | CodeGraphRelativeTarget)[],
) {
  const workspace: CodeGraphWorkspace = {projects, diagnostics: [], fingerprint: 'fixture', workspaces: []};
  const reference: CodeGraphReference = {
    edgeId: 'edge',
    evidencePath: path,
    evidenceSpan: {line: 1, column: 1, endLine: 1, endColumn: 1},
    lookupTiers,
    provenance: 'syntactic',
    relation: 'calls',
    ...(relativeTargets === undefined
      ? {}
      : {
          relativeTargets: EffectArray.map(relativeTargets, target =>
            Predicate.isString(target) ? {bareHops: [], path: target} : target,
          ),
        }),
    resolutionDomain: 'typescript',
    sourceName: 'main',
    targetName: 'value',
  };
  const facts: CodeGraphFileFacts = {path, symbols: [], edges: [], references: [reference], diagnostics: []};
  return createWorkspaceAttributor(workspace)([facts])[0].references![0];
}

function pathKey(path: string, suffix = 'name:value') {
  return `typescript:path:${encodeURIComponent(path)}:${suffix}`;
}

describe('workspace reference scopes', () => {
  it('keeps exact file lookups bounded as unrelated dependencies grow', () => {
    const dependencies = Array.from({length: 16}, (_, index) => project(`dep${index}`, `packages/dep${index}`));
    const projects = [
      project(
        'app',
        'app',
        EffectArray.map(dependencies, dependency => dependency.id),
      ),
      ...dependencies,
    ];
    const key = pathKey('packages/dep0/index.ts');
    expect(attribute(projects, [[key]]).flat()).toEqual([
      Effect.pipe(key, EffectString.replace('typescript:', 'typescript:dep0:')),
    ]);
    const local = pathKey('app/local.ts', 'qualified:value:arity:2');
    expect(attribute(projects, [[local]]).flat()).toEqual([
      Effect.pipe(local, EffectString.replace('typescript:', 'typescript:app:')),
    ]);
    // A same-file `this.value()` member key belongs to its own file's project only.
    const member = pathKey('app/local.ts', 'member:instance:value');
    expect(attribute(projects, [[member]]).flat()).toEqual([
      Effect.pipe(member, EffectString.replace('typescript:', 'typescript:app:')),
    ]);
  });

  it('uses symbol ownership for nested source roots, modules, and encoded paths', () => {
    const projects = [
      project('app', 'app', ['parent', 'nested']),
      project('parent', 'packages'),
      {...project('nested', 'elsewhere'), sourceRoots: ['packages/shared']},
    ];
    const module = `typescript:module:${encodeURIComponent('packages/shared/a:b ü.ts')}`;
    const key = pathKey('packages/shared/a:b ü.ts', 'qualified:value:implementation');
    expect(attribute(projects, [[module, key]]).flat()).toEqual([
      Effect.pipe(module, EffectString.replace('typescript:', 'typescript:nested:')),
      Effect.pipe(key, EffectString.replace('typescript:', 'typescript:nested:')),
    ]);
    expect(attribute(projects, [[pathKey('elsewhere/local.ts')]]).flat()).toEqual([
      Effect.pipe(pathKey('elsewhere/local.ts'), EffectString.replace('typescript:', 'typescript:nested:')),
    ]);
  });

  it('preserves fallback keys and does not grant access to undeclared dependencies', () => {
    const projects = [project('app', 'app', ['dependency']), project('dependency', 'dep'), project('hidden', 'hidden')];
    const unknown = [
      'typescript:name:value',
      'typescript:path:%ZZ:name:value',
      pathKey('unknown/index.ts'),
      'global:name:value',
    ];
    expect(attribute(projects, [unknown])).toEqual([
      EffectArray.map(unknown, key => Effect.pipe(key, EffectString.replace(/^typescript:/u, 'typescript:app:'))),
      EffectArray.map(unknown, key =>
        Effect.pipe(key, EffectString.replace(/^typescript:/u, 'typescript:dependency:')),
      ),
    ]);
    expect(attribute(projects, [[pathKey('hidden/index.ts')]])).toEqual([[]]);
  });

  it('gives a file reached by a relative specifier the scope of its owner', () => {
    const projects = [project('app', 'app'), project('lib', 'lib')];
    const scoped = (scope: string, key: string) =>
      Effect.pipe(key, EffectString.replace('typescript:', `typescript:${scope}:`));
    const target = pathKey('lib/build.ts');
    const unowned = pathKey('shared/util.ts');
    expect(attribute(projects, [[target]])).toEqual([[]]);
    expect(attribute(projects, [[target, unowned]], 'app/main.ts', ['lib/build.ts', 'shared/util.ts'])).toEqual([
      [scoped('lib', target), unowned],
    ]);
    // The marker of one file gives no access to another file.
    expect(attribute(projects, [[target]], 'app/main.ts', ['lib/other.ts'])).toEqual([[]]);
    // An importer without a project keeps unscoped keys for everything else.
    expect(attribute(projects, [[target]], 'scripts/run.ts')).toEqual([[target]]);
    expect(attribute(projects, [[target, unowned]], 'scripts/run.ts', ['lib/build.ts'])).toEqual([
      [unowned, scoped('lib', target)],
    ]);
  });

  it('follows a bare reexport only when the project of the reexport has access', () => {
    const target = pathKey('lib/build.ts');
    const scoped = Effect.pipe(target, EffectString.replace('typescript:', 'typescript:lib:'));
    const through = (from: string, to = 'lib/build.ts') =>
      attribute(
        [project('app', 'app'), project('barrel', 'barrel', ['lib']), project('lib', 'lib'), project('other', 'other')],
        [[target]],
        'app/main.ts',
        [{bareHops: [{from, to}], path: 'lib/build.ts'}],
      );
    expect(through('barrel/index.ts')).toEqual([[scoped]]);
    expect(through('lib/index.ts')).toEqual([[scoped]]);
    expect(through('other/index.ts')).toEqual([[]]);
    expect(through('shared/index.ts')).toEqual([[]]);
    expect(through('barrel/index.ts', 'shared/index.ts')).toEqual([[]]);
  });

  it('removes the relative marker before facts are stored', () => {
    const projects = [project('app', 'app')];
    for (const path of ['app/main.ts', 'scripts/run.ts'])
      for (const marker of [['app/util.ts'], []])
        expect(attributeReference(projects, [[pathKey('app/util.ts')]], path, marker)).not.toHaveProperty(
          'relativeTargets',
        );
  });

  it('follows stored reexports with the scope that a full index gives', () => {
    const key = (scope: string, path: string) => `typescript:${scope}:path:${encodeURIComponent(path)}:name:value`;
    const enrich = (
      specifier: string,
      barrelDependencies: readonly string[],
      dependencies: readonly string[] = [],
      targetPaths: readonly string[] = ['lib/build.ts'],
    ) => {
      const projects = [
        project('app', 'app', dependencies),
        project('barrel', 'barrel', barrelDependencies),
        project('lib', 'lib'),
      ];
      const reference = attributeReference(projects, [[pathKey('barrel/index.ts')]], 'app/main.ts', [
        'barrel/index.ts',
      ]);
      const edge: CodeGraphEdge = {
        confidence: 1,
        evidencePath: 'app/main.ts',
        evidenceSpan: reference.evidenceSpan,
        id: 'import',
        provenance: 'syntactic',
        relation: 'imports',
        sourceName: 'app/main.ts',
        targetName: `import:${encodeURIComponent(specifier)}:value:value`,
      };
      const facts = {path: 'app/main.ts', symbols: [], edges: [edge], references: [reference], diagnostics: []};
      const reexports = EffectArray.map(targetPaths, (targetPath, index) => ({
        importedName: 'value',
        localName: 'value',
        sourcePath: targetPaths[index - 1] ?? 'barrel/index.ts',
        targetPath,
      }));
      return enrichPersistedTypeScriptReexports([facts], reexports, {
        projects,
        diagnostics: [],
        fingerprint: 'fixture',
        workspaces: [],
      })?.[0].references?.[0].lookupTiers;
    };
    expect(enrich('../barrel', [])).toEqual([[key('lib', 'lib/build.ts')]]);
    expect(enrich('barrel', ['lib'], ['barrel', 'lib'])).toEqual([[key('lib', 'lib/build.ts')]]);
    // A bare import gives no access to what the barrel reexports from another package.
    expect(enrich('barrel', ['lib'], ['barrel'])).toEqual([[key('barrel', 'lib/build.ts')]]);
    expect(enrich('../barrel', ['lib'])).toEqual([[key('lib', 'lib/build.ts')]]);
    // A path alias gives no access to a file without a project, and the stored reexport can be one: rebuild.
    expect(enrich('../barrel', [], [], ['shared/util.ts'])).toBeUndefined();
    expect(enrich('../barrel', [], [], ['shared/util.ts', 'barrel/build.ts'])).toBeUndefined();
  });

  it('preserves ordered resolution outcomes while pruning impossible scopes without mutating inputs', () => {
    FC.assert(
      FC.property(
        FC.integer({min: 1, max: 16}),
        FC.array(
          FC.array(
            FC.record({
              owner: FC.integer({min: 0, max: 18}),
              name: FC.constantFrom('a', 'b'),
              suffix: FC.constantFrom('', ':arity:1', ':implementation', ':merge-canonical'),
            }),
            {maxLength: 5},
          ),
          {maxLength: 5},
        ),
        (count, inputs) => {
          const projects = [
            project(
              'app',
              'app',
              Array.from({length: count}, (_, i) => `dep${i}`),
            ),
            ...Array.from({length: 19}, (_, i) => project(`dep${i}`, `dep${i}`)),
          ];
          const tiers = EffectArray.map(inputs, tier =>
            EffectArray.map(tier, ({owner, name, suffix}) => pathKey(`dep${owner}/index.ts`, `name:${name}${suffix}`)),
          );
          const before = structuredClone(tiers);
          const legacy = EffectArray.flatMap(tiers, tier => [
            EffectArray.map(tier, key => Effect.pipe(key, EffectString.replace('typescript:', 'typescript:app:'))),
            EffectArray.flatMap(projects.slice(1, count + 1), dependency =>
              EffectArray.map(tier, key =>
                Effect.pipe(key, EffectString.replace('typescript:', `typescript:${dependency.id}:`)),
              ),
            ),
          ]);
          const keys = new Set(
            EffectArray.flatMap(inputs, tier =>
              EffectArray.map(
                tier,
                ({owner, name, suffix}) =>
                  `typescript:dep${owner}:path:${encodeURIComponent(`dep${owner}/index.ts`)}:name:${name}${suffix}`,
              ),
            ),
          );
          const resolve = (values: readonly (readonly string[])[]) =>
            EffectOption.getOrUndefined(
              EffectArray.findFirst(
                EffectArray.map(values, tier =>
                  [
                    ...new Set(
                      EffectArray.filter(
                        tier,
                        (key, __effectArrayIndex) => __effectArrayIndex in tier && keys.has(key),
                      ),
                    ),
                  ].sort(),
                ),
                tier => tier.length > 0,
              ),
            ) ?? [];
          expect(resolve(attribute(projects, tiers))).toEqual(resolve(legacy));
          expect(tiers).toEqual(before);
          expect(attribute(projects, tiers).flat().length).toBeLessThanOrEqual(tiers.flat().length);
        },
      ),
      {numRuns: 100},
    );
  });
});
