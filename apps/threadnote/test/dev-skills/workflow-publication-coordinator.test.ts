import {isJsonObject} from '@threadnote/platform/json';
import {Array as EffectArray} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect, it} from 'vitest';
import fc from 'fast-check';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {persistCodexCloudProfile} from '../../src/codex/profile.js';
import {resolveWorkflowBinding} from '../../src/workflow_memory/profile.js';
import {bindWorkflow, readOptionalResource, withWorkflowLock} from '../../src/workflow_memory/journal.js';
import {assertWorkflowPublicationVerified, runWorkflowPublication} from '../../src/workflow_memory/publication.js';
import {runShareSync} from '../../src/share/sync.js';
import {runWorkflowMemory} from '../../src/workflow_memory/index.js';
import {prepareCursorCloudSharedMemory, writeCursorCloudSharedMemory} from '../../src/mcp/server/memory.js';
import {
  assertPublicationText,
  type WorkflowPublicationNode,
  type WorkflowPublicationRequest,
} from '../../src/workflow_memory/publication_contract.js';
import type {WorkflowBinding, WorkflowReadResult} from '../../src/workflow_memory/protocol.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {publicationDiagnostics} from './workflow-publication-diagnostics.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

function assertWorkflowReadResult(
  value: unknown,
): asserts value is Pick<WorkflowReadResult, 'canonicalUri' | 'revision'> {
  if (
    !isJsonObject(value) ||
    value.status !== 'ok' ||
    typeof value.canonicalUri !== 'string' ||
    typeof value.revision !== 'string'
  )
    throw new Error('Expected a successful workflow read result.');
}

const graph: readonly WorkflowPublicationNode[] = [
  {
    key: 'architecture',
    role: 'architecture',
    topic: 'design',
    body: 'Approved architecture — 仕様.',
    codeRefs: [],
    relations: [],
  },
  {
    key: 'spec',
    role: 'spec',
    topic: 'behavior',
    body: 'REQ-1 and SC-1: Approved behavior.',
    codeRefs: [],
    relations: [],
  },
];
const fixture = Effect.fn('test.workflowPublicationCoordinator.fixture')(function* (
  prefix = 'threadnote-publication-coordinator-',
  selectedGraphProject?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix}));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  const worktree = path.join(home, 'share/worktrees/default');
  const git = (cwd: string, args: readonly string[]) => runCommandEffect('git', ['-C', cwd, ...args]);
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(repo);
  yield* git(repo, ['init', '--initial-branch=main']);
  yield* git(repo, ['config', 'user.email', 'test@example.invalid']);
  yield* git(repo, ['config', 'user.name', 'Publication Test']);
  yield* git(repo, ['remote', 'add', 'origin', 'https://example.invalid/source.git']);
  yield* fs.makeDirectory(path.join(repo, 'src'));
  yield* fs.writeFileString(path.join(repo, 'src/value.ts'), 'export const value = 1;\n');
  yield* git(repo, ['add', '.']);
  yield* git(repo, ['commit', '-m', 'source']);
  const sourceCommit = Effect2.pipe((yield* git(repo, ['rev-parse', 'HEAD'])).stdout, EffectString.trim);
  yield* git(root, ['init', '--bare', '--initial-branch=main', remote]);
  yield* git(root, ['clone', remote, worktree]);
  yield* git(worktree, ['config', 'user.email', 'test@example.invalid']);
  yield* git(worktree, ['config', 'user.name', 'Publication Test']);
  // Git for Windows has core.autocrlf=true, which gives the files that a sync checks out CRLF line endings.
  yield* git(worktree, ['config', 'core.autocrlf', 'false']);
  yield* fs.writeFileString(path.join(worktree, 'README.md'), 'Shared fixture\n');
  yield* git(worktree, ['add', '.']);
  yield* git(worktree, ['commit', '-m', 'seed']);
  yield* git(worktree, ['push', 'origin', 'main']);
  yield* fs.writeFileString(
    path.join(home, 'share', 'teams.json'),
    JSON.stringify({
      version: 1,
      defaultTeam: 'default',
      teams: {default: {name: 'default', access: 'read-write', remote, worktree, gitdir: path.join(worktree, '.git')}},
    }),
  );
  const config = {
    account: 'local',
    agentContextHome: home,
    agentId: 'test',
    user: 'tester',
    manifestPath: path.join(home, 'manifest.yaml'),
    manifestSource: selectedGraphProject === undefined ? ('bundled-example' as const) : ('configured' as const),
  };
  if (selectedGraphProject !== undefined)
    yield* fs.writeFileString(
      config.manifestPath,
      JSON.stringify({
        version: 1,
        projects: [
          {name: 'Alpha', path: repo, seed: [], uri: 'threadnote://resources/repos/alpha'},
          {
            name: 'Beta',
            path: repo,
            seed: [],
            uri: 'threadnote://resources/repos/beta',
            graph: {closure: 'dependencies', roots: ['src']},
          },
        ],
      }),
    );
  yield* persistCodexCloudProfile(config, ['default']);
  const context = {
    ...system,
    currentDirectory: () => repo,
    environment: () =>
      EffectRecord.fromEntries(
        EffectArray.filter(
          EffectRecord.toEntries(system.environment()),
          ([key]) => !Effect2.pipe(key, EffectString.startsWith('THREADNOTE_')),
        ),
      ),
  };
  const binding = yield* resolveWorkflowBinding(
    config,
    {
      protocolVersion: 1,
      action: 'bind',
      workflowRunId: 'workflow-publication',
      project: 'fixture',
      featureId: 'feature',
      generation: 'bundle-v1',
    },
    selectedGraphProject,
  ).pipe(Effect.provideService(SystemInfo, context));
  const state = yield* bindWorkflow(config, binding);
  const call = (input: WorkflowPublicationRequest) =>
    withWorkflowLock(config, binding.bindingId, runWorkflowPublication(config, state, input)).pipe(
      Effect.provideService(SystemInfo, context),
    );
  const preview = (nodes = graph) =>
    call({
      protocolVersion: 1,
      bindingId: binding.bindingId,
      action: 'publication-preview',
      sourceCommit,
      graph: {nodes},
    });
  const approve = (approvalDigest: string, decision: 'approve' | 'defer' | 'reject' = 'approve') =>
    call({
      protocolVersion: 1,
      bindingId: binding.bindingId,
      action: 'publication-approve',
      approvalDigest,
      decision,
      approvalEvidence: 'User approved the displayed content, selected team and final relation graph.',
    });
  const publish = (approvalDigest: string) =>
    call({protocolVersion: 1, bindingId: binding.bindingId, action: 'publication-publish', approvalDigest});
  const guard = withWorkflowLock(
    config,
    binding.bindingId,
    assertWorkflowPublicationVerified(config, binding.bindingId),
  ).pipe(Effect.provideService(SystemInfo, context));
  return {
    fs,
    path,
    home,
    repo,
    remote,
    worktree,
    git,
    config,
    binding,
    context,
    preview,
    approve,
    publish,
    guard,
    sourceCommit,
  };
});

describe('approved workflow graph publication', () => {
  effectIt.effect('captures and publishes in the bound graph project when the memory project differs', () =>
    Effect.gen(function* () {
      const f = yield* fixture('threadnote-publication-scope-', 'Alpha');
      expect(f.binding.project).toBe('fixture');
      expect(f.binding.graphProject).toBe('Alpha');
      yield* (yield* CodeGraphIndexer).index({
        cwd: f.repo,
        threadnoteHome: f.home,
        ensureVectors: false,
        project: {uri: 'threadnote://resources/repos/alpha'},
      });
      const preview = yield* f.preview([{...graph[0], codeRefs: ['src/value.ts']}]);
      if (!('stages' in preview)) return yield* Effect.die('Expected scoped publication preview');
      expect(preview.nodes[0].codeCitations).toMatchObject([{sourceCommit: f.sourceCommit}]);
      yield* f.approve(preview.approvalDigest);
      expect(yield* f.publish(preview.approvalDigest)).toMatchObject({verifiedReadback: true});
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  for (const boundary of process.platform === 'win32' ? [245, 247, 249] : [200, 206, 212]) {
    effectIt.effect(`verifies exact final and external blobs with explicit revision boundaries ${boundary}`, () =>
      Effect.gen(function* () {
        const f = yield* fixture('tn-');
        const commands = yield* CommandExecutor;
        const reads: {spec: string; separated: boolean}[] = [];
        const observed = CommandExecutor.of({
          ...commands,
          execute: (executable, args, options) => {
            if (
              args[0] === '-C' &&
              args[1] === f.worktree &&
              args[2] === 'show' &&
              /^[a-f0-9]{40}(?:[a-f0-9]{24})?:/u.test(args[3] ?? '')
            ) {
              reads.push({spec: args[3], separated: args[4] === '--'});
            }
            return commands.execute(executable, args, options);
          },
        });
        yield* Effect.gen(function* () {
          const prefixBytes = Buffer.byteLength(f.path.join(f.worktree, 'durable/projects/fixture/x')) - 1;
          const length = process.platform === 'win32' ? boundary - prefixBytes : boundary;
          // Graph topic + binding suffix + .md is 20 bytes; external topic + .md is 3.
          expect(length).toBeGreaterThan(20);
          expect(length).toBeLessThanOrEqual(212);
          const input = {
            operation: 'create' as const,
            bodyText: 'Independent external dependency — 仕様.\n',
            metadata: {
              kind: 'durable' as const,
              status: 'active' as const,
              project: 'fixture',
              // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
              topic: 'e'.repeat(length - 3),
              memoryId: `tn_${Effect2.pipe(sha256HexSync(`external-${length}`), EffectString.slice(0, 20))}`,
              timestamp: '2026-10-20T00:00:00.000Z',
              sourceAgentClient: 'test',
            },
          };
          const scope = {team: 'default', root: 'threadnote://user/tester/memories/shared/default'};
          const external = yield* prepareCursorCloudSharedMemory(f.config, scope, input);
          expect((yield* writeCursorCloudSharedMemory(f.config, scope, input)).isError).not.toBe(true);
          const node = {
            ...graph[0],
            // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
            topic: 'x'.repeat(length - 20),
            body: 'Independent final body — 仕様.\n',
            relations: [{type: 'depends_on', uri: external.memoryUri}],
          };
          const preview = yield* f.preview([node]);
          if (!('nodes' in preview)) return yield* Effect.die('Expected publication preview');
          for (const uri of [external.memoryUri, preview.nodes[0].canonicalUri]) {
            const relative = Effect2.pipe(uri, EffectString.split('/shared/default/'))[1];
            expect(Buffer.byteLength(f.path.basename(relative))).toBe(length);
            if (process.platform === 'win32') {
              const absolute = f.path.join(f.worktree, relative);
              expect(Buffer.byteLength(absolute)).toBe(prefixBytes + length);
              expect(Buffer.byteLength(absolute)).toBeLessThan(260);
              expect(absolute.length).toBeLessThan(260);
              expect(absolute.length + 41).toBeGreaterThan(260);
            }
          }
          yield* f.approve(preview.approvalDigest);
          const before = reads.length;
          const published = yield* f.publish(preview.approvalDigest);
          expect(published).toMatchObject({status: 'ok', verifiedReadback: true});
          expect(yield* f.guard).toEqual(published);
          expect(yield* f.publish(preview.approvalDigest)).toEqual(published);
          const relevant = reads.slice(before);
          expect(
            EffectArray.some(relevant, read =>
              Effect2.pipe(
                read.spec,
                EffectString.endsWith(Effect2.pipe(external.memoryUri, EffectString.split('/shared/default/'))[1]),
              ),
            ),
          ).toBe(true);
          expect(
            EffectArray.some(relevant, read =>
              Effect2.pipe(
                read.spec,
                EffectString.endsWith(
                  Effect2.pipe(preview.nodes[0].canonicalUri, EffectString.split('/shared/default/'))[1],
                ),
              ),
            ),
          ).toBe(true);
          expect(EffectArray.every(relevant, read => read.separated)).toBe(true);
          expect(yield* readOptionalResource(f.config, external.memoryUri)).toBe(external.memory);
          const remoteCommit = Effect2.pipe((yield* f.git(f.remote, ['rev-parse', 'main'])).stdout, EffectString.trim);
          for (const uri of [external.memoryUri, preview.nodes[0].canonicalUri]) {
            const relative = Effect2.pipe(uri, EffectString.split('/shared/default/'))[1];
            expect((yield* f.git(f.remote, ['show', `${remoteCommit}:${relative}`, '--'])).stdout).toBe(
              yield* readOptionalResource(f.config, uri),
            );
          }
          expect(
            Effect2.pipe(
              parseMemoryDocument(external.memoryUri, (yield* readOptionalResource(f.config, external.memoryUri))!)
                ?.body,
              effectOptionalString =>
                effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
            ),
          ).toBe(Effect2.pipe(input.bodyText, EffectString.trim));
          expect(
            Effect2.pipe(
              parseMemoryDocument(
                preview.nodes[0].canonicalUri,
                (yield* readOptionalResource(f.config, preview.nodes[0].canonicalUri))!,
              )?.body,
              effectOptionalString =>
                effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
            ),
          ).toBe(Effect2.pipe(node.body, EffectString.trim));
        }).pipe(Effect.provideService(CommandExecutor, observed));
      }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
    );
  }

  effectIt.effect('publishes and replays the three approved stages before admitting draft retirement', context => {
    const diagnostics = publicationDiagnostics();
    const report = (event: 'aborted' | 'finished') =>
      process.stderr.write(`WORKFLOW_PUBLICATION_DIAGNOSTICS ${JSON.stringify({event, ...diagnostics.snapshot()})}\n`);
    const aborted = () => report('aborted');
    context.signal.addEventListener('abort', aborted, {once: true});
    context.onTestFinished(() => {
      context.signal.removeEventListener('abort', aborted);
      report('finished');
    });
    return Effect.gen(function* () {
      const commands = yield* CommandExecutor;
      return yield* Effect.gen(function* () {
        diagnostics.phase('fixture');
        const f = yield* fixture();
        diagnostics.phase('preview');
        const preview = yield* f.preview();
        if (!('stages' in preview)) return yield* Effect.die('Expected preview');
        expect(preview.stages).toHaveLength(3);
        expect(EffectArray.every(preview.nodes, node => node.relations.length === 1)).toBe(true);
        expect(Effect2.pipe((yield* f.git(f.remote, ['rev-list', '--count', 'main'])).stdout, EffectString.trim)).toBe(
          '1',
        );
        diagnostics.phase('approval-refusal');
        expect(yield* f.publish(preview.approvalDigest).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: {code: 'publication-approval-required'},
        });
        diagnostics.phase('approve');
        yield* f.approve(preview.approvalDigest);
        diagnostics.phase('publish');
        const result = yield* f.publish(preview.approvalDigest);
        expect(result).toMatchObject({status: 'ok', verifiedReadback: true});
        diagnostics.phase('replay');
        expect(yield* f.publish(preview.approvalDigest)).toEqual(result);
        diagnostics.phase('retirement-guard');
        expect(yield* f.guard).toEqual(result);
        diagnostics.phase('remote-verification');
        expect(Effect2.pipe((yield* f.git(f.remote, ['rev-list', '--count', 'main'])).stdout, EffectString.trim)).toBe(
          '4',
        );
        const files = (yield* f.git(f.remote, ['ls-tree', '-r', '--name-only', 'main'])).stdout;
        expect(files).not.toMatch(/handoff|workflow-memory|\.publication/);
        diagnostics.phase('canonical-readback');
        for (const node of preview.nodes) {
          const content = yield* readOptionalResource(f.config, node.canonicalUri);
          expect(parseMemoryDocument(node.canonicalUri, content!)?.metadata.relations).toEqual(node.relations);
        }
      }).pipe(
        Effect.provideService(
          CommandExecutor,
          CommandExecutor.of({
            ...commands,
            execute: (executable, args, options) =>
              diagnostics.observe(executable, args, commands.execute(executable, args, options)),
          }),
        ),
      );
    }).pipe(
      Effect.onExit(() => Effect.sync(() => diagnostics.phase('teardown'))),
      TestClock.withLive,
      provideTestLayer(ApplicationLayer),
    );
  });

  effectIt.effect(
    'keeps a partially pushed graph pending and resumes its committed stage without duplicates',
    context => {
      const diagnostics = publicationDiagnostics();
      const report = (event: 'aborted' | 'finished') =>
        process.stderr.write(
          `WORKFLOW_PUBLICATION_DIAGNOSTICS ${JSON.stringify({test: 'partial-push', event, ...diagnostics.snapshot()})}\n`,
        );
      const aborted = () => report('aborted');
      context.signal.addEventListener('abort', aborted, {once: true});
      context.onTestFinished(() => {
        context.signal.removeEventListener('abort', aborted);
        report('finished');
      });
      return Effect.gen(function* () {
        const commands = yield* CommandExecutor;
        return yield* Effect.gen(function* () {
          diagnostics.phase('fixture');
          const f = yield* fixture();
          diagnostics.phase('preview');
          const preview = yield* f.preview();
          diagnostics.phase('hook-install');
          const hook = f.path.join(f.remote, 'hooks', 'pre-receive');
          // Allow architecture, reject spec. No production state enters the shared repository.
          yield* f.fs.writeFileString(hook, '#!/bin/sh\n[ "$(git rev-list --count refs/heads/main)" -lt 2 ]\n', {
            mode: 0o700,
          });
          diagnostics.phase('approve');
          yield* f.approve(preview.approvalDigest);
          diagnostics.phase('publish');
          const pending = yield* f.publish(preview.approvalDigest);
          expect(pending).toMatchObject({status: 'pending', stage: 'spec:create', committed: {version: 1}});
          diagnostics.phase('pending-guard');
          expect(yield* f.guard.pipe(Effect.result)).toMatchObject({_tag: 'Failure'});
          diagnostics.phase('hook-removal');
          yield* f.fs.remove(hook);
          diagnostics.phase('resume');
          expect(yield* f.publish(preview.approvalDigest)).toMatchObject({status: 'ok', verifiedReadback: true});
          diagnostics.phase('remote-verification');
          expect(
            Effect2.pipe((yield* f.git(f.remote, ['rev-list', '--count', 'main'])).stdout, EffectString.trim),
          ).toBe('4');
          diagnostics.phase('retirement-guard');
          expect(yield* f.guard).toMatchObject({verifiedReadback: true});
        }).pipe(
          Effect.provideService(
            CommandExecutor,
            CommandExecutor.of({
              ...commands,
              execute: (executable, args, options) =>
                diagnostics.observe(executable, args, commands.execute(executable, args, options)),
            }),
          ),
        );
      }).pipe(
        Effect.onExit(() => Effect.sync(() => diagnostics.phase('teardown'))),
        TestClock.withLive,
        provideTestLayer(ApplicationLayer),
      );
    },
  );

  effectIt.effect('invalidates approval on content changes and supports a standalone final node', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const first = yield* f.preview([graph[0]]);
      yield* f.approve(first.approvalDigest);
      const changed = yield* f.preview([{...graph[0], body: 'Revised approved architecture.'}]);
      expect(changed.approvalDigest).not.toBe(first.approvalDigest);
      expect(yield* f.publish(first.approvalDigest).pipe(Effect.result)).toMatchObject({
        _tag: 'Failure',
        failure: {code: 'publication-approval-changed'},
      });
      for (const decision of ['defer', 'reject'] as const) {
        yield* f.approve(changed.approvalDigest, decision);
        expect(yield* f.publish(changed.approvalDigest).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: {code: 'publication-approval-required'},
        });
      }
      yield* f.approve(changed.approvalDigest);
      expect(yield* f.publish(changed.approvalDigest)).toMatchObject({status: 'ok', verifiedReadback: true});
      expect(Effect2.pipe((yield* f.git(f.remote, ['rev-list', '--count', 'main'])).stdout, EffectString.trim)).toBe(
        '2',
      );
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('rejects source HEAD changes and unavailable citations without publishing', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      expect(yield* f.preview([{...graph[0], codeRefs: ['src/value.ts']}]).pipe(Effect.result)).toMatchObject({
        _tag: 'Failure',
      });
      const preview = yield* f.preview([graph[0]]);
      yield* f.approve(preview.approvalDigest);
      yield* f.git(f.repo, ['commit', '--allow-empty', '-m', 'new source']);
      expect(yield* f.publish(preview.approvalDigest).pipe(Effect.result)).toMatchObject({
        _tag: 'Failure',
        failure: {code: 'publication-source-changed'},
      });
      expect(Effect2.pipe((yield* f.git(f.remote, ['rev-list', '--count', 'main'])).stdout, EffectString.trim)).toBe(
        '1',
      );
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('captures native current clean citations and preserves them in the remote document', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* (yield* CodeGraphIndexer).index({threadnoteHome: f.home, cwd: f.repo, ensureVectors: false});
      const preview = yield* f.preview([{...graph[0], codeRefs: ['src/value.ts']}]);
      if (!('stages' in preview)) return yield* Effect.die('Expected preview');
      expect(preview.nodes[0].codeCitations).toMatchObject([
        {sourceCommit: f.sourceCommit, sourceDirty: false, repositoryIdentityKind: 'remote'},
      ]);
      yield* f.approve(preview.approvalDigest);
      yield* f.fs.writeFileString(f.path.join(f.repo, 'src/value.ts'), 'export const value = 2;\n');
      expect(yield* f.publish(preview.approvalDigest).pipe(Effect.result)).toMatchObject({_tag: 'Failure'});
      expect(Effect2.pipe((yield* f.git(f.remote, ['rev-list', '--count', 'main'])).stdout, EffectString.trim)).toBe(
        '1',
      );
      yield* f.fs.writeFileString(f.path.join(f.repo, 'src/value.ts'), 'export const value = 1;\n');
      expect(yield* f.publish(preview.approvalDigest)).toMatchObject({verifiedReadback: true});
      const content = yield* readOptionalResource(f.config, preview.nodes[0].canonicalUri);
      expect(parseMemoryDocument(preview.nodes[0].canonicalUri, content!)?.metadata.codeCitations).toEqual(
        preview.nodes[0].codeCitations,
      );
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('does not admit retirement after a final remote node is overwritten', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const preview = yield* f.preview([graph[0]]);
      if (!('stages' in preview)) return yield* Effect.die('Expected preview');
      yield* f.approve(preview.approvalDigest);
      yield* f.publish(preview.approvalDigest);
      const relative = Effect2.pipe(preview.nodes[0].canonicalUri, EffectString.split('/shared/default/'))[1];
      yield* f.fs.writeFileString(f.path.join(f.worktree, relative), 'Concurrent shared edit\n');
      yield* f.git(f.worktree, ['add', relative]);
      yield* f.git(f.worktree, ['commit', '-m', 'concurrent edit']);
      yield* f.git(f.worktree, ['push', 'origin', 'main']);
      expect(yield* f.guard.pipe(Effect.result)).toMatchObject({
        _tag: 'Failure',
        failure: {code: 'publication-readback-conflict'},
      });
      expect((yield* f.git(f.remote, ['show', `main:${relative}`])).stdout).toBe('Concurrent shared edit\n');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  for (const decision of ['reject', 'defer'] as const)
    effectIt.effect(
      `does not publish another binding's pending commit after its approval is revoked by ${decision}`,
      context => {
        const diagnostics = publicationDiagnostics();
        const report = (event: 'aborted' | 'finished') =>
          process.stderr.write(
            `WORKFLOW_PUBLICATION_DIAGNOSTICS ${JSON.stringify({test: `revoked-${decision}`, event, ...diagnostics.snapshot()})}\n`,
          );
        const aborted = () => report('aborted');
        context.signal.addEventListener('abort', aborted, {once: true});
        context.onTestFinished(() => {
          context.signal.removeEventListener('abort', aborted);
          report('finished');
        });
        return Effect.gen(function* () {
          const commands = yield* CommandExecutor;
          return yield* Effect.gen(function* () {
            diagnostics.phase('fixture');
            const f = yield* fixture();
            const remoteBefore = Effect2.pipe(
              (yield* f.git(f.remote, ['rev-parse', 'main'])).stdout,
              EffectString.trim,
            );
            diagnostics.phase('first-preview');
            const first = yield* f.preview([graph[0]]);
            if (!('stages' in first)) return yield* Effect.die('Expected preview');
            diagnostics.phase('first-approve');
            yield* f.approve(first.approvalDigest);
            const hook = f.path.join(f.remote, 'hooks', 'pre-receive');
            yield* f.fs.writeFileString(hook, '#!/bin/sh\nexit 1\n', {mode: 0o700});
            diagnostics.phase('first-blocked-push');
            const pending = yield* f.publish(first.approvalDigest);
            expect(pending).toMatchObject({status: 'pending', committed: {version: 1}});
            const firstCommit = Effect2.pipe(
              (yield* f.git(f.worktree, ['rev-parse', 'HEAD'])).stdout,
              EffectString.trim,
            );
            diagnostics.phase('first-revoke');
            yield* f.approve(first.approvalDigest, decision);
            yield* f.fs.remove(hook);
            const binding = yield* resolveWorkflowBinding(f.config, {
              protocolVersion: 1,
              action: 'bind',
              workflowRunId: 'independent-workflow',
              project: 'fixture',
              featureId: 'independent-feature',
              generation: 'bundle-v1',
            }).pipe(Effect.provideService(SystemInfo, f.context));
            const state = yield* bindWorkflow(f.config, binding);
            const call = (request: WorkflowPublicationRequest) =>
              withWorkflowLock(f.config, binding.bindingId, runWorkflowPublication(f.config, state, request)).pipe(
                Effect.provideService(SystemInfo, f.context),
              );
            diagnostics.phase('second-binding-preview');
            const second = yield* call({
              protocolVersion: 1,
              bindingId: binding.bindingId,
              action: 'publication-preview',
              sourceCommit: f.sourceCommit,
              graph: {
                nodes: [{...graph[0], topic: 'independent-design', body: 'Independently approved architecture.'}],
              },
            });
            diagnostics.phase('second-approve');
            yield* call({
              protocolVersion: 1,
              bindingId: binding.bindingId,
              action: 'publication-approve',
              approvalDigest: second.approvalDigest,
              decision: 'approve',
              approvalEvidence: 'Approve only the displayed independent graph.',
            });
            diagnostics.phase('second-blocked-publish');
            expect(
              yield* call({
                protocolVersion: 1,
                bindingId: binding.bindingId,
                action: 'publication-publish',
                approvalDigest: second.approvalDigest,
              }),
            ).toMatchObject({status: 'pending'});
            diagnostics.phase('revoked-approval-check');
            expect(Effect2.pipe((yield* f.git(f.remote, ['rev-parse', 'main'])).stdout, EffectString.trim)).toBe(
              remoteBefore,
            );
            expect(
              (yield* f.git(f.worktree, [
                'show',
                `${firstCommit}:${Effect2.pipe(first.nodes[0].canonicalUri, EffectString.split('/shared/default/'))[1]}`,
              ])).stdout,
            ).toBe(first.stages[0].content);
            expect(yield* f.publish(first.approvalDigest).pipe(Effect.result)).toMatchObject({
              _tag: 'Failure',
              failure: {code: 'publication-approval-required'},
            });
            // Nothing was discarded: explicit renewed approval lets A publish, then B retries its own commit.
            diagnostics.phase('renew-first-approval');
            yield* f.approve(first.approvalDigest);
            diagnostics.phase('resume-first');
            expect(yield* f.publish(first.approvalDigest)).toMatchObject({verifiedReadback: true});
            diagnostics.phase('resume-second');
            expect(
              yield* call({
                protocolVersion: 1,
                bindingId: binding.bindingId,
                action: 'publication-publish',
                approvalDigest: second.approvalDigest,
              }),
            ).toMatchObject({verifiedReadback: true});
          }).pipe(
            Effect.provideService(
              CommandExecutor,
              CommandExecutor.of({
                ...commands,
                execute: (executable, args, options) =>
                  diagnostics.observe(executable, args, commands.execute(executable, args, options)),
              }),
            ),
          );
        }).pipe(
          Effect.onExit(() => Effect.sync(() => diagnostics.phase('teardown'))),
          TestClock.withLive,
          provideTestLayer(ApplicationLayer),
        );
      },
    );

  for (const change of ['delete', 'archive', 'replace'] as const)
    effectIt.effect(
      `keeps drafts when an external target has a remote ${change} hidden by stale native cache`,
      context => {
        const diagnostics = publicationDiagnostics();
        const report = (event: 'aborted' | 'finished') =>
          process.stderr.write(
            `WORKFLOW_PUBLICATION_DIAGNOSTICS ${JSON.stringify({test: `external-${change}`, event, ...diagnostics.snapshot()})}\n`,
          );
        const aborted = () => report('aborted');
        context.signal.addEventListener('abort', aborted, {once: true});
        context.onTestFinished(() => {
          context.signal.removeEventListener('abort', aborted);
          report('finished');
        });
        return Effect.gen(function* () {
          const commands = yield* CommandExecutor;
          return yield* Effect.gen(function* () {
            diagnostics.phase('fixture');
            const f = yield* fixture();
            const scope = {team: 'default', root: 'threadnote://user/tester/memories/shared/default'};
            const input = {
              operation: 'create' as const,
              bodyText: 'Approved external architecture dependency.',
              metadata: {
                kind: 'durable' as const,
                status: 'active' as const,
                project: 'fixture',
                topic: 'external-dependency',
                memoryId: 'tn_1234567890abcdef1234',
                timestamp: '2026-10-20T00:00:00.000Z',
                sourceAgentClient: 'test',
              },
            };
            const external = yield* prepareCursorCloudSharedMemory(f.config, scope, input);
            const peer = f.path.join(f.home, `peer-${change}`);
            yield* f.git(f.home, ['clone', f.remote, peer]);
            yield* f.git(peer, ['config', 'user.email', 'peer@example.invalid']);
            yield* f.git(peer, ['config', 'user.name', 'External Target Peer']);
            const path = Effect2.pipe(external.memoryUri, EffectString.split('/shared/default/'))[1];
            // A file that a person or a formatter writes ends with a line break. The sync stores the text without it.
            yield* f.fs.makeDirectory(f.path.dirname(f.path.join(peer, path)), {recursive: true});
            yield* f.fs.writeFileString(f.path.join(peer, path), `${external.memory}\n`);
            yield* f.git(peer, ['add', path]);
            yield* f.git(peer, ['commit', '-m', 'external dependency']);
            yield* f.git(peer, ['push', 'origin', 'main']);
            yield* runShareSync(f.config, {team: 'default'});
            expect(yield* readOptionalResource(f.config, external.memoryUri)).toBe(external.memory);
            diagnostics.phase('preview');
            const body = 'Private draft retained until the complete approved graph is remotely verified.\n';
            const draft: unknown = yield* runWorkflowMemory(f.config, {
              protocolVersion: 1,
              bindingId: f.binding.bindingId,
              action: 'create',
              operationId: 'private-draft',
              artifactKey: 'draft',
              sourceRunId: 'writer',
              role: 'root',
              body,
              bodySha256: sha256HexSync(body),
              expectedRevision: null,
            }).pipe(Effect.provideService(SystemInfo, f.context));
            assertWorkflowReadResult(draft);
            const draftBefore = yield* readOptionalResource(f.config, draft.canonicalUri);
            const preview = yield* f.preview([
              {...graph[0], relations: [{type: 'depends_on', uri: external.memoryUri}]},
            ]);
            diagnostics.phase('approve');
            yield* f.approve(preview.approvalDigest);
            diagnostics.phase('publish');
            expect(yield* f.publish(preview.approvalDigest)).toMatchObject({verifiedReadback: true});
            if (change === 'delete') yield* f.git(peer, ['rm', path]);
            else {
              const record = parseMemoryDocument(external.memoryUri, external.memory)!;
              const modified = formatMemoryDocument(
                record.headerTitle,
                {
                  ...record.metadata,
                  ...(change === 'archive' ? {status: 'archived' as const} : {memoryId: 'tn_abcdef1234567890abcd'}),
                },
                record.body,
              );
              yield* f.fs.writeFileString(f.path.join(peer, path), modified);
              yield* f.git(peer, ['add', path]);
            }
            yield* f.git(peer, ['commit', '-m', `external dependency ${change}`]);
            yield* f.git(peer, ['pull', '--rebase', 'origin', 'main']);
            yield* f.git(peer, ['push', 'origin', 'main']);
            expect(yield* readOptionalResource(f.config, external.memoryUri)).toBe(external.memory);
            diagnostics.phase('remote-verification');
            expect(yield* f.publish(preview.approvalDigest).pipe(Effect.result)).toMatchObject({
              _tag: 'Failure',
              failure: {code: 'publication-readback-conflict'},
            });
            diagnostics.phase('replay');
            expect(yield* f.guard.pipe(Effect.result)).toMatchObject({
              _tag: 'Failure',
              failure: {code: 'publication-readback-conflict'},
            });
            diagnostics.phase('retirement-guard');
            expect(
              yield* runWorkflowMemory(f.config, {
                protocolVersion: 1,
                bindingId: f.binding.bindingId,
                action: 'archive',
                operationId: 'retire-private-draft',
                artifactKey: 'draft',
                sourceRunId: 'writer',
                role: 'root',
                uri: draft.canonicalUri,
                expectedRevision: draft.revision,
              }).pipe(Effect.provideService(SystemInfo, f.context), Effect.result),
            ).toMatchObject({
              _tag: 'Failure',
              failure: {code: 'publication-readback-conflict'},
            });
            diagnostics.phase('canonical-readback');
            expect(yield* readOptionalResource(f.config, draft.canonicalUri)).toBe(draftBefore);
          }).pipe(
            Effect.provideService(
              CommandExecutor,
              CommandExecutor.of({
                ...commands,
                execute: (executable, args, options) =>
                  diagnostics.observe(executable, args, commands.execute(executable, args, options)),
              }),
            ),
          );
        }).pipe(
          Effect.onExit(() => Effect.sync(() => diagnostics.phase('teardown'))),
          TestClock.withLive,
          provideTestLayer(ApplicationLayer),
        );
      },
    );

  it('rejects private references through bounded JSON and URL encoding layers', () => {
    const binding: WorkflowBinding = {
      bindingId: 'publication-text-fixture',
      workflowRunId: 'publication-text-fixture',
      profile: 'desktop',
      project: 'fixture',
      featureId: 'publication-text',
      generation: '1',
      home: '/Users/private/threadnote',
      repo: '/work/project',
      account: 'local',
      user: 'tester',
      agentId: 'test',
      sharedRoots: [],
      artifactLifetime: 'local-home',
    };
    fc.assert(
      fc.property(
        fc.constantFrom(
          'threadnote://user/tester/memories/handoffs/active/task.md',
          '/Users/private/threadnote/workflow-memory/run.json',
          '/work/project/.context/task.json',
          String.raw`C:\Users\private\threadnote\workflow-memory\run.json`,
        ),
        fc.array(fc.constantFrom('unicode', 'percent', 'slash'), {minLength: 0, maxLength: 3}),
        (privateText, encodings) => {
          const encode = (value: string) =>
            EffectArray.reduce(encodings, value, (text, encoding) =>
              encoding === 'unicode'
                ? EffectArray.join(
                    EffectArray.map(
                      [...text],
                      character =>
                        `\\u${Effect2.pipe(
                          Effect2.pipe(
                            character,
                            EffectString.charCodeAt(0),
                            Effect2.Option.getOrElse(() => NaN),
                          ).toString(16),
                          EffectString.padStart(4, '0'),
                        )}`,
                    ),
                    '',
                  )
                : encoding === 'percent'
                  ? EffectArray.join(
                      EffectArray.map(
                        [...text],
                        character =>
                          `%${Effect2.pipe(
                            Effect2.pipe(
                              character,
                              EffectString.charCodeAt(0),
                              Effect2.Option.getOrElse(() => NaN),
                            ).toString(16),
                            EffectString.padStart(2, '0'),
                          )}`,
                      ),
                      '',
                    )
                  : Effect2.pipe(text, EffectString.replace(/[\\/]/gu, '\\$&')),
            );
          const inspect = (value: string) =>
            assertPublicationText(
              `Embedded ${JSON.stringify({value: encode(value)})}`,
              binding,
              'threadnote://user/tester/memories/shared/default',
            );
          expect(() => inspect(privateText)).toThrow();
          expect(() => inspect('threadnote://user/tester/memories/shared/default/design.md')).not.toThrow();
        },
      ),
      {
        numRuns: 120,
        examples: [
          ['threadnote://user/tester/memories/handoffs/active/task.md', ['unicode']],
          ['threadnote://user/tester/memories/handoffs/active/task.md', ['unicode', 'slash']],
        ],
      },
    );
    expect(() =>
      assertPublicationText(
        encodeURIComponent('/mnt/秘密/source/file.ts'),
        {...binding, repo: '/mnt/秘密/source'},
        'threadnote://user/tester/memories/shared/default',
      ),
    ).toThrow();
  });
});
