import {expect, it} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import type {RuntimeConfig} from '@threadnote/workspace/config';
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
    expect(String(yield* runHandoff(config, {project: 'demo', topic: 'empty'}).pipe(Effect.flip))).toContain('--task');
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);
