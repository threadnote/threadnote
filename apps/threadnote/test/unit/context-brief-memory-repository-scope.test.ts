import {describe, expect, it} from 'vitest';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Layer} from 'effect';
import {TestCommandExecutorLayer, TestSystemInfoLayer} from '../helpers/system-layer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import * as BunServices from '@effect/platform-bun/BunServices';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  contextBriefMemoryEligibility,
  contextBriefMemoryEligibilityPolicy,
  memoryCitesOnlyOtherRepositories,
  memoryLacksRepositoryCitation,
} from '../../src/context_brief/memory_evidence.js';

const testLayer = Layer.mergeAll(
  BunServices.layer,
  TestSystemInfoLayer,
  TestCommandExecutorLayer.pipe(Layer.provideMerge(BunServices.layer), Layer.provide(TestSystemInfoLayer)),
);

const here = 'repository-here';
const cite = (repositoryId: string) => ({repositoryId, repositoryIdentityKind: 'remote'});

describe('context brief memory repository scope', () => {
  effectIt.effect('recalls repository memories for a graph scope name but keeps a named full project', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-brief-scope-memory-'});
      const repository = yield* fs.realPath(home);
      const config: RuntimeConfig = {
        account: 'local',
        agentContextHome: home,
        agentId: 'threadnote',
        manifestPath: `${home}/seed-manifest.yaml`,
        user: 'tester',
      };
      yield* fs.writeFileString(
        config.manifestPath,
        `version: 1\nprojects:\n` +
          `  - name: vscode\n    path: ${repository}\n    uri: threadnote://resources/repos/vscode\n    seed: []\n` +
          `  - name: editor\n    path: ${repository}\n    uri: threadnote://resources/repos/editor\n    seed: []\n` +
          `    graph:\n      closure: dependencies\n      include: []\n      roots: [src/vs/editor]\n`,
      );
      // A named graph scope vouches for the checkout: no repository citation is required, even outside Git.
      expect(
        contextBriefMemoryEligibilityPolicy({callerCwd: repository, kind: 'repository'}, 'limit editor tabs', {
          kind: 'repository',
          configured: false,
          graphScope: 'editor',
        }).repositoryCitationRequired,
      ).toBeUndefined();
      // A checkout whose repository project resolves to `vscode`.
      yield* Effect.sync(() => {
        for (const command of [
          ['git', 'init', '-q', repository],
          ['git', '-C', repository, 'remote', 'add', 'origin', 'https://example.com/acme/vscode.git'],
        ]) {
          const result = Bun.spawnSync(command);
          if (result.exitCode !== 0)
            throw new Error(`${EffectArray.join(command, ' ')} failed: ${result.stderr.toString()}`);
        }
      });
      const scope = {callerCwd: repository, kind: 'repository'} as const;
      const projects = (project?: string) =>
        contextBriefMemoryEligibility(
          config,
          project === undefined ? scope : {...scope, project},
          'limit editor tabs',
        ).pipe(
          Effect.map(eligibility =>
            eligibility.policy.kind === 'candidate-policy' &&
            eligibility.policy.projects.mode === 'allow-projects-and-projectless'
              ? eligibility.policy.projects.projects
              : [],
          ),
        );
      expect(yield* projects()).toEqual(['vscode']);
      // A graph scope selects code, not memories: it keeps the repository memories and adds its own name.
      expect(yield* projects('EDITOR')).toEqual(['editor', 'vscode']);
      // A configured project without a graph block is still the explicit memory project.
      expect(yield* projects('vscode')).toEqual(['vscode']);
      expect(yield* projects('other')).toEqual(['other']);
    }).pipe(provideTestLayer(testLayer)),
  );

  it('drops a projectless memory only when every citation names another repository', () => {
    expect(memoryCitesOnlyOtherRepositories({kind: 'durable', codeCitations: [cite('elsewhere')]}, here)).toBe(true);
    expect(
      memoryCitesOnlyOtherRepositories({kind: 'durable', codeCitations: [cite('elsewhere'), cite(here)]}, here),
    ).toBe(false);
    // Uncited projectless guidance and project-scoped memories keep their normal eligibility.
    expect(memoryCitesOnlyOtherRepositories({kind: 'durable'}, here)).toBe(false);
    expect(
      memoryCitesOnlyOtherRepositories({kind: 'durable', project: 'other', codeCitations: [cite('elsewhere')]}, here),
    ).toBe(false);
    expect(memoryCitesOnlyOtherRepositories({kind: 'preference', codeCitations: [cite('elsewhere')]}, here)).toBe(
      false,
    );
    // A local identity is not stable across remotes and moves, so it never drops a memory.
    expect(
      memoryCitesOnlyOtherRepositories(
        {kind: 'durable', codeCitations: [{repositoryId: 'elsewhere', repositoryIdentityKind: 'local'}]},
        here,
      ),
    ).toBe(false);
    // Without a resolved caller repository nothing is dropped.
    expect(memoryCitesOnlyOtherRepositories({kind: 'durable', codeCitations: [cite('elsewhere')]}, undefined)).toBe(
      false,
    );
  });

  it('requires a repository citation for projectless memories only when no project is configured', () => {
    const scope = {callerCwd: '/work/vscode', kind: 'repository'} as const;
    const derived = {kind: 'repository', project: 'vscode'} as const;
    expect(
      contextBriefMemoryEligibilityPolicy(scope, 'limit editor tabs', {...derived, configured: false})
        .repositoryCitationRequired,
    ).toBe(true);
    expect(
      contextBriefMemoryEligibilityPolicy(scope, 'limit editor tabs', {...derived, configured: true})
        .repositoryCitationRequired,
    ).toBeUndefined();
    // An explicit project is the caller's own scope choice.
    expect(
      contextBriefMemoryEligibilityPolicy({...scope, project: 'vscode'}, 'limit editor tabs', {
        kind: 'repository',
        configured: false,
      }).repositoryCitationRequired,
    ).toBeUndefined();
  });

  it('keeps a projectless memory in an unconfigured repository only when it cites that repository', () => {
    // Uncited projectless memories from other work are not evidence for this repository.
    expect(memoryLacksRepositoryCitation({kind: 'durable'}, here)).toBe(true);
    expect(memoryLacksRepositoryCitation({kind: 'durable', codeCitations: [cite('elsewhere')]}, here)).toBe(true);
    expect(memoryLacksRepositoryCitation({kind: 'durable', codeCitations: [cite('elsewhere'), cite(here)]}, here)).toBe(
      false,
    );
    expect(
      memoryLacksRepositoryCitation(
        {kind: 'durable', codeCitations: [{repositoryId: here, repositoryIdentityKind: 'local'}]},
        here,
      ),
    ).toBe(false);
    // Without a caller identity no projectless memory can prove relevance.
    expect(memoryLacksRepositoryCitation({kind: 'durable', codeCitations: [cite(here)]}, undefined)).toBe(true);
    // Project memories keep the eligibility policy result, and preferences stay global guidance.
    expect(memoryLacksRepositoryCitation({kind: 'durable', project: 'vscode'}, here)).toBe(false);
    expect(memoryLacksRepositoryCitation({kind: 'preference'}, here)).toBe(false);
  });
});
