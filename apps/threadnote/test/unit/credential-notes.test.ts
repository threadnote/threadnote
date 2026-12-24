import {expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {planContextBrief} from '@threadnote/context/planner';
import {createMemoryCodeCitation, MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {formatMemoryDocument, parseMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {proposeTopicMaintenanceEnrollment} from '@threadnote/memory/topic-maintenance';
import {loadRecallIndexData} from '@threadnote/recall/index';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {retrieveContextBriefMemoryEvidence} from '../../src/context_brief/memory_evidence.js';
import {EffectMcpServerRegistry} from '../../src/effect/ai/mcp.js';
import {captureConsole} from '../../src/effect/console.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {registerStoreTool} from '../../src/mcp/server/store.js';
import {runHandoff, runRemember} from '../../src/memory/commands.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

// Built from parts, so that no scanner takes this file for a leak.
const TOKEN = `gh${'p_'}${EffectString.repeat(18)('a1')}`;
const SECRET = `made-up-${EffectString.repeat(4)('7b')}`;
const LOCAL_PATH = '/Users/tester/project';

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-credential-notes-'});
  const manifestPath = path.join(home, 'seed-manifest.yaml');
  yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'test',
    codeGraph: 'off',
    manifestPath,
    user: 'tester',
  };
  return {config, fs, memories: path.join(home, 'data/local/user/tester/memories'), path};
});

it.effect('a personal save with a credential succeeds and names only the kind of the credential', () =>
  Effect.gen(function* () {
    const {config, fs, memories, path} = yield* fixture;
    const server = new EffectMcpServerRegistry();
    registerStoreTool(server, config, 'remember_context', 'Store.');
    const save = (args: Readonly<Record<string, unknown>>) =>
      Effect.map(server.invokeTool('remember_context', {project: 'demo', topic: 'deploy', ...args}), result => {
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        return JSON.stringify(result.content);
      });
    expect(yield* save({text: `The key is ${TOKEN} for the job.`})).toContain('GitHub token');
    expect(yield* fs.readFileString(path.join(memories, 'durable/projects/demo/deploy.md'))).toContain(TOKEN);

    for (const [topic, args] of [
      ['client', {sourceAgentClient: TOKEN}],
      ['keywords', {keywords: `password: ${SECRET}`}],
    ] as const) {
      const result = yield* save({...args, text: 'A rule.', topic});
      expect(result).toContain('Warning: this note seems to contain a credential');
      expect(result).not.toContain(TOKEN);
      expect(result).not.toContain(SECRET);
    }
    // The store redacts the outcome, so no credential is in this note.
    const outcome = {attempted: `Used ${TOKEN}`, result: 'failed'};
    expect(yield* save({outcome, text: 'A rule.', topic: 'outcome'})).not.toContain('credential');
    expect(yield* save({text: `The key is in the vault. See ${LOCAL_PATH}.`, topic: 'plain'})).not.toContain(
      'credential',
    );
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('the CLI saves of a note and of a handoff give the same warning', () =>
  Effect.gen(function* () {
    const {config} = yield* fixture;
    const remember = (text: string, topic: string, keywords?: readonly string[]) =>
      captureConsole(runRemember(config, {keywords, project: 'demo', text, topic}));
    const {output} = yield* remember(`The key is ${TOKEN}.`, 'deploy');
    expect(output).toContain('Stored memory');
    expect(output).toContain('GitHub token');
    expect(output).not.toContain(TOKEN);
    expect((yield* remember(`See ${LOCAL_PATH}.`, 'plain')).output).not.toContain('credential');
    expect((yield* remember('A rule.', 'keywords', [`password: ${SECRET}`])).output).toContain('credential');
    const handoff = yield* captureConsole(
      runHandoff(config, {project: 'demo', task: `Rotate ${TOKEN}`, topic: 'deploy'}),
    );
    expect(handoff.output).toContain('GitHub token');
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('the brief shows no credential of a note, and keeps its local paths', () =>
  Effect.gen(function* () {
    const {config, fs, memories, path} = yield* fixture;
    const write = Effect.fn(function* (
      kind: 'durable' | 'handoff',
      name: string,
      body: string,
      citations?: MemoryMetadata['codeCitations'],
    ) {
      const file = path.join(memories, kind === 'durable' ? 'durable/projects' : 'handoffs/active', 'demo', name);
      yield* fs.makeDirectory(path.dirname(file), {recursive: true});
      const content = formatMemoryDocument(
        'MEMORY',
        {
          codeCitations: citations,
          kind,
          memoryId: `tn_${EffectString.slice(0, -3)(name)}`,
          project: 'demo',
          schemaVersion: MEMORY_SCHEMA_VERSION,
          sourceAgentClient: 'test',
          status: 'active',
          timestamp: '2026-12-01T10:00:00.000Z',
          topic: `release ${TOKEN}`,
        },
        body,
      );
      const enrolled =
        citations === undefined
          ? content
          : proposeTopicMaintenanceEnrollment(
              parseMemoryDocument('threadnote://user/tester/memories/durable/projects/demo/a.md', content)!,
              {
                paragraphs: [{citationIds: [citations[0].id], role: 'descriptive', support: 'direct'}],
              },
            ).content;
      yield* fs.writeFileString(file, enrolled);
    });
    // The excerpt ends inside this token, so the text must be redacted before the cut.
    yield* write('durable', 'prose.md', `Release job at ${LOCAL_PATH}. ${EffectString.repeat(180)('x')} ${TOKEN}`);
    yield* write('durable', 'card.md', `Applies to: release job\nInvariant: use ${TOKEN}\nVerify: run ${LOCAL_PATH}`);
    yield* write('handoff', 'state.md', `task: release job\ndecisions: use ${TOKEN}\nnext_step: run ${LOCAL_PATH}`);
    const citation = createMemoryCodeCitation({
      evidenceRetention: 'capsule-retained',
      extractorSet: 'native-code-graph-13',
      fileContentHash: {algorithm: 'sha256', value: EffectString.repeat(64)('a')},
      path: 'src/release.ts',
      repositoryId: EffectString.repeat(64)('b'),
      repositoryIdentityKind: 'remote',
      sourceCommit: EffectString.repeat(40)('c'),
      sourceDirty: false,
      sourceSnapshotId: `cgsn_${EffectString.repeat(40)('d')}`,
      target: {kind: 'file'},
      version: 1,
    });
    // Topic maintenance pins the text of the note with a hash. The redaction must not make that proof invalid.
    yield* write('durable', 'pinned.md', `Release job at ${LOCAL_PATH} with ${TOKEN}`, [citation]);
    yield* loadRecallIndexData(config, {includeInactive: false});
    const plan = planContextBrief({
      budgetTokens: 1_500,
      mode: 'brief',
      scope: {callerCwd: memories, kind: 'repository', project: 'demo'},
      task: 'release job',
    });
    const {candidates} = yield* retrieveContextBriefMemoryEvidence(config, plan.memory);
    expect(candidates).toHaveLength(4);
    expect(EffectArray.filter(candidates, ({topicMaintenance}) => topicMaintenance !== undefined)).toHaveLength(1);
    for (const candidate of candidates) {
      expect(JSON.stringify(candidate)).not.toContain(EffectString.slice(0, 8)(TOKEN));
      // The continuation card of a handoff has its own rule for paths.
      if (candidate.kind === 'durable') expect(JSON.stringify(candidate)).toContain(LOCAL_PATH);
    }
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);
