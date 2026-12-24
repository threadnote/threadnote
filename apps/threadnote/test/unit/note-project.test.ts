import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {runCommandEffect} from '@threadnote/platform/command';
import {formatMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {isJsonObject} from '@threadnote/platform/json';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {EffectMcpServerAdapter, EffectMcpServerRegistry} from '../../src/effect/ai/mcp.js';
import {captureConsole} from '../../src/effect/console.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {documentCallerContentHash} from '../../src/mcp/server/memory_content_hash.js';
import {prepareSharedMemoryProposal} from '../../src/mcp/server/memory_proposal.js';
import {registerCandidateMemoryTools} from '../../src/mcp/server/recall.js';
import {registerStoreTool} from '../../src/mcp/server/store.js';
import {runHandoff, runRemember, runRememberFromCli} from '../../src/memory/commands.js';
import type {RememberOptions} from '../../src/types.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const ROOT = 'threadnote://user/tester/memories';
const GENERAL = `${ROOT}/durable/projects/general`;
const NOTE: MemoryMetadata = {
  kind: 'durable',
  sourceAgentClient: 'test',
  status: 'active',
  timestamp: '2026-01-02T00:00:00.000Z',
};
const REVIEW = Schema.Struct({
  candidates: Schema.NonEmptyArray(Schema.Struct({candidateId: Schema.String, topic: Schema.String})),
  reviewId: Schema.String,
  revision: Schema.Finite,
});
const REPLACE = /replaceUri: "|--replace /u;

/** One home and a function that makes a repository with `src/a.ts` and its own remote. */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-note-project-'}));
  const home = path.join(base, 'home');
  yield* fs.makeDirectory(home);
  const manifestPath = path.join(home, 'manifest.yaml');
  yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'test',
    codeGraph: 'off',
    manifestPath,
    user: 'tester',
  };
  const repository = Effect.fn(function* (owner: string, name: string) {
    const cwd = path.join(base, owner, name);
    yield* fs.makeDirectory(path.join(cwd, 'src'), {recursive: true});
    yield* fs.writeFileString(path.join(cwd, 'src/a.ts'), 'export const a = 1;\n');
    const git = (...args: readonly string[]) =>
      runCommandEffect('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args]);
    yield* git('init', '--quiet');
    yield* git('remote', 'add', 'origin', `https://git.example.test/${owner}/${name}.git`);
    yield* git('add', '.');
    yield* git('commit', '--quiet', '--no-gpg-sign', '-m', 'base');
    return cwd;
  });
  const server = new EffectMcpServerRegistry();
  registerStoreTool(server, config, 'remember_context', 'Store memory.');
  const mcp = (input: Readonly<Record<string, unknown>>) =>
    Effect.map(server.invokeTool('remember_context', {kind: 'durable', topic: 'testing', ...input}), result => ({
      failed: result.isError === true,
      text: EffectArray.join(
        EffectArray.flatMap(result.content, part => (part.type === 'text' ? [part.text] : [])),
        '\n',
      ),
      structured: isJsonObject(result.structuredContent) ? result.structuredContent : undefined,
      uri: isJsonObject(result.structuredContent) ? result.structuredContent.memoryUri : undefined,
    }));
  /** The same answer from the command line. */
  const cli = (options: RememberOptions) =>
    captureConsole(runRemember(config, {kind: 'durable', topic: 'testing', ...options})).pipe(
      Effect.map(({output}) => ({
        failed: false,
        text: output,
        uri: /Stored memory: (\S+)/u.exec(output)?.[1],
      })),
      Effect.catch(error =>
        Effect.succeed({failed: true, text: error instanceof Error ? error.message : String(error), uri: undefined}),
      ),
    );
  const read = (uri: unknown) =>
    fs.readFileString(path.join(home, 'data/local', EffectString.replace('threadnote://', '')(String(uri))));
  /** A stored file as an earlier version wrote it. */
  const seed = Effect.fn(function* (
    uri: string,
    name: Pick<MemoryMetadata, 'kind' | 'project' | 'topic'>,
    body: string,
  ) {
    const file = path.join(home, 'data/local', EffectString.replace('threadnote://', '')(uri));
    yield* fs.makeDirectory(path.dirname(file), {recursive: true});
    yield* fs.writeFileString(file, formatMemoryDocument('MEMORY', {...NOTE, ...name}, body));
  });
  return {base, cli, config, mcp, read, repository, seed};
});

describe('the project of a saved note', () => {
  effectIt.effect('two repositories keep their own note of one topic', () =>
    Effect.gen(function* () {
      const {cli, mcp, read, repository} = yield* fixture;
      const swr = yield* repository('vercel', 'swr');
      const requests = yield* repository('psf', 'requests');
      const first = yield* mcp({callerCwd: swr, codeRefs: ['src/a.ts'], text: 'swr: run pnpm test'});
      const second = yield* mcp({callerCwd: requests, codeRefs: ['src/a.ts'], text: 'requests: run tox'});
      expect(first).toMatchObject({failed: false, uri: `${ROOT}/durable/projects/swr/testing.md`});
      expect(second).toMatchObject({failed: false, uri: `${ROOT}/durable/projects/requests/testing.md`});
      expect(yield* read(first.uri)).toContain('swr: run pnpm test');

      const incident = yield* mcp({callerCwd: swr, kind: 'incident', text: 'swr outage'});
      expect(incident.uri).toBe(`${ROOT}/incidents/active/swr/testing.md`);
      const line = yield* cli({callerCwd: requests, text: 'requests: lint', topic: 'lint'});
      expect(line.uri).toBe(`${ROOT}/durable/projects/requests/lint.md`);

      // Another repository replaces the cited note only when the call names its project.
      const replace = String(first.uri);
      for (const refused of [
        yield* mcp({callerCwd: requests, replaceUri: replace, text: 'requests: run nox'}),
        yield* cli({callerCwd: requests, replace, text: 'requests: run nox'}),
      ]) {
        expect(refused.failed).toBe(true);
        expect(refused.text).toMatch(/belongs to another repository \(project "swr"\).+"requests"/u);
      }
      expect(yield* read(first.uri)).toContain('swr: run pnpm test');
      const named = yield* mcp({callerCwd: requests, project: 'swr', replaceUri: replace, text: 'swr: pnpm t'});
      expect(named).toMatchObject({failed: false, uri: first.uri});

      // A replacement from another directory does not move a note.
      expect(yield* mcp({callerCwd: swr, replaceUri: line.uri, text: 'Lint.', topic: 'lint'})).toMatchObject({
        failed: false,
        uri: line.uri,
      });
      expect(yield* cli({callerCwd: swr, replace: line.uri, text: 'Lint all.', topic: 'lint'})).toMatchObject({
        failed: false,
        uri: line.uri,
      });
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'a repository with the same name and another remote replaces a note only when the call names the project',
    () =>
      Effect.gen(function* () {
        const {cli, mcp, read, repository} = yield* fixture;
        const ours = yield* repository('ours', 'api');
        const theirs = yield* repository('theirs', 'api');
        const first = yield* mcp({callerCwd: ours, codeRefs: ['src/a.ts'], text: 'ours: run make'});
        const before = yield* read(first.uri);
        for (const refused of [
          yield* mcp({callerCwd: theirs, text: 'theirs: run just'}),
          yield* cli({callerCwd: theirs, text: 'theirs: run just'}),
        ]) {
          expect(refused).toMatchObject({failed: true});
          // A handoff worker of the MCP server keeps 300 characters of some refusals.
          expect(EffectString.slice(0, 300)(refused.text)).toMatch(
            /If this repository moved, .+ name the project "api" and .+durable\/projects\/api\/testing\.md/u,
          );
        }
        // The same repository can replace its note.
        expect((yield* mcp({callerCwd: ours, text: 'ours: run ninja'})).text).toContain(`replaceUri: "${first.uri}"`);
        expect((yield* cli({callerCwd: ours, text: 'ours: run ninja'})).text).toContain(`--replace ${first.uri}`);
        expect(yield* read(first.uri)).toBe(before);

        // The repository moves: its ID follows the remote address.
        yield* runCommandEffect('git', [
          '-C',
          ours,
          'remote',
          'set-url',
          'origin',
          'https://git.example.test/new/api.git',
        ]);
        const replace = String(first.uri);
        const cited = (text: string) => /"repositoryId":"([^"]+)"/u.exec(text)?.[1];
        for (const refused of [
          yield* mcp({callerCwd: ours, replaceUri: replace, text: 'ours: run ninja'}),
          yield* cli({callerCwd: ours, replace, text: 'ours: run ninja'}),
        ]) {
          expect(refused.failed).toBe(true);
          expect(refused.text).toMatch(/If this repository moved, .+ name its project: "api"\. For a different note/u);
        }
        expect(yield* read(first.uri)).toBe(before);
        const update = {callerCwd: ours, codeRefs: ['src/a.ts'], project: 'api', text: 'ours: run ninja'};
        expect(yield* mcp({...update, replaceUri: replace})).toMatchObject({failed: false, uri: replace});
        const moved = cited(yield* read(replace));
        expect(moved).toBeDefined();
        expect(moved).not.toBe(cited(before));
        // The command line can do the same, here from the other repository.
        expect(yield* cli({...update, callerCwd: theirs, replace})).toMatchObject({failed: false, uri: replace});
        expect(cited(yield* read(replace))).not.toBe(moved);
      }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a note without a project stays in place, and a new note names it', () =>
    Effect.gen(function* () {
      const {base, cli, mcp, read, repository} = yield* fixture;
      const swr = yield* repository('vercel', 'swr');
      // No repository: the note has no project.
      const old = yield* mcp({callerCwd: base, text: 'Old way to test.'});
      expect(old.uri).toBe(`${GENERAL}/testing.md`);
      const again = yield* mcp({callerCwd: base, text: 'Another subject.'});
      expect(again.failed).toBe(true);
      expect(again.text).toContain('has no project, so it can belong to another repository');

      const replaced = yield* mcp({callerCwd: swr, replaceUri: old.uri, text: 'Newer way to test.'});
      expect(replaced).toMatchObject({failed: false, uri: old.uri});
      expect(yield* cli({callerCwd: swr, replace: String(old.uri), text: 'Newest way to test.'})).toMatchObject({
        failed: false,
        uri: old.uri,
      });

      const own = yield* mcp({callerCwd: swr, text: 'swr: run pnpm test'});
      expect(own).toMatchObject({failed: false, uri: `${ROOT}/durable/projects/swr/testing.md`});
      expect(own.text).toContain(`${GENERAL}/testing.md`);
      expect(yield* read(old.uri)).toContain('Newest way to test.');
      yield* mcp({callerCwd: base, kind: 'incident', text: 'Old outage.'});
      expect((yield* cli({callerCwd: swr, kind: 'incident', text: 'swr outage'})).text).toContain(
        `${ROOT}/incidents/active/general/testing.md`,
      );

      // The user can move the note with a project.
      const moved = yield* mcp({
        callerCwd: swr,
        project: 'swr',
        replaceUri: old.uri,
        text: 'Old',
        topic: 'old-testing',
      });
      expect(moved.uri).toBe(`${ROOT}/durable/projects/swr/old-testing.md`);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('topics that lose their letters in an address have their own notes', () =>
    Effect.gen(function* () {
      const {base, cli, mcp, read} = yield* fixture;
      const billing = yield* mcp({callerCwd: base, project: 'demo', text: 'Lease is 30 seconds.', topic: '請求'});
      const auth = yield* mcp({callerCwd: base, project: 'demo', text: 'Refresh after 5 minutes.', topic: '認証'});
      expect(billing.failed || auth.failed).toBe(false);
      expect(auth.uri).not.toBe(billing.uri);
      const again = yield* cli({callerCwd: base, project: 'demo', text: 'Other.', topic: '請求'});
      expect(again).toMatchObject({failed: true, text: expect.stringContaining(`--replace ${billing.uri}`)});
      expect(yield* read(billing.uri)).toContain('Lease is 30 seconds.');

      // `C++` and `C#` still share an address, so the second one is refused and nothing advises to replace the first.
      const plus = yield* mcp({callerCwd: base, project: 'demo', text: 'Use clang.', topic: 'C++ build'});
      for (const refused of [
        yield* mcp({callerCwd: base, project: 'demo', text: 'Use dotnet.', topic: 'C# build'}),
        yield* cli({callerCwd: base, project: 'demo', text: 'Use dotnet.', topic: 'C# build'}),
        yield* mcp({callerCwd: base, project: 'demo', replaceUri: plus.uri, text: 'Use dotnet.', topic: 'C# build'}),
        yield* cli({
          callerCwd: base,
          project: 'demo',
          replace: String(plus.uri),
          text: 'Use dotnet.',
          topic: 'C# build',
        }),
      ]) {
        expect(refused.failed).toBe(true);
        expect(refused.text).toMatch(/"C\+\+ build".+"C# build"/u);
        expect(refused.text).not.toMatch(REPLACE);
      }
      expect(yield* read(plus.uri)).toContain('Use clang.');
      yield* mcp({callerCwd: base, project: 'demo', text: 'One.', topic: 'a/b/c'});
      const spelled = yield* mcp({callerCwd: base, project: 'demo', text: 'Two.', topic: 'a-b-c'});
      expect(spelled.text).toContain('with the topic "a/b/c"');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a note of an earlier version stays the note of its own topic', () =>
    Effect.gen(function* () {
      const {base, cli, mcp, read, seed} = yield* fixture;
      const uri = `${ROOT}/durable/projects/demo/unknown.md`;
      yield* seed(uri, {kind: 'durable', project: 'demo', topic: '請求'}, 'Lease is 30 seconds.');
      const demo = {callerCwd: base, project: 'demo'};
      expect((yield* mcp({...demo, text: 'Other.', topic: '請求'})).text).toContain(`replaceUri: "${uri}"`);
      for (const refused of [
        yield* mcp({...demo, replaceUri: uri, text: 'Refresh.', topic: '認証'}),
        yield* cli({...demo, replace: uri, text: 'Refresh.', topic: '認証'}),
      ]) {
        expect(refused.failed).toBe(true);
        expect(refused.text).toMatch(/"請求".+"認証"/u);
        expect(refused.text).not.toMatch(REPLACE);
      }
      const auth = yield* cli({...demo, text: 'Refresh.', topic: '認証'});
      expect(auth.failed).toBe(false);
      expect(auth.uri).not.toBe(uri);
      expect(yield* read(uri)).toContain('Lease is 30 seconds.');
      expect(yield* mcp({...demo, replaceUri: uri, text: 'Lease is 40 seconds.', topic: '請求'})).toMatchObject({uri});
      expect(yield* cli({...demo, replace: uri, text: 'Lease is 50 seconds.', topic: '請求'})).toMatchObject({uri});
      expect(yield* read(uri)).toContain('Lease is 50 seconds.');
      // A new topic at another address is a rename.
      const renamed = yield* mcp({...demo, replaceUri: uri, text: 'Lease is 50 seconds.', topic: 'billing'});
      expect(renamed.uri).toBe(`${ROOT}/durable/projects/demo/billing.md`);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the receipt names each dropped code reference, and a line number is not a missing file', () =>
    Effect.gen(function* () {
      const {mcp, read, repository} = yield* fixture;
      const swr = yield* repository('vercel', 'swr');
      const saved = yield* mcp({
        callerCwd: swr,
        codeRefs: ['src/a.ts:1', 'src/gone.ts', 'cgs_0123456789abcdef'],
        text: 'Test with pnpm.',
      });
      expect(saved.structured).toMatchObject({uncitedCodePaths: 2});
      expect(saved.structured?.uncitedCodeRefs).toEqual(['src/gone.ts', 'cgs_0123456789abcdef']);
      expect(saved.text).toContain('src/gone.ts (no regular file in this checkout)');
      expect(yield* read(saved.uri)).toContain('src/a.ts');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a topic that is only the file name of the address keeps the stored topic', () =>
    Effect.gen(function* () {
      const {base, cli, mcp, read} = yield* fixture;
      const demo = {callerCwd: base, project: 'demo'};
      const budget = yield* mcp({...demo, text: 'Ten.', topic: 'R&D budget'});
      const replace = String(budget.uri);
      expect(replace).toBe(`${ROOT}/durable/projects/demo/r-d-budget.md`);
      for (const saved of [
        yield* mcp({...demo, replaceUri: replace, text: 'Twelve.', topic: 'r-d-budget'}),
        yield* cli({...demo, replace, text: 'Twelve.', topic: 'r-d-budget'}),
        yield* mcp({...demo, replaceUri: replace, text: 'Twelve.', topic: 'R&D budget'}),
      ])
        expect(saved).toMatchObject({failed: false, uri: replace});
      expect(yield* read(replace)).toContain('topic: R&D budget');

      // Without a note to replace, the same topic is the name of another note.
      const refused = yield* mcp({...demo, text: 'Other.', topic: 'r-d-budget'});
      expect(refused.failed).toBe(true);
      expect(refused.text).not.toMatch(REPLACE);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a team proposal takes the file name as the topic only for the note that it replaces', () =>
    Effect.gen(function* () {
      const {config, seed} = yield* fixture;
      const scope = {root: `${ROOT}/shared/team`, team: 'team'};
      const replaceUri = `${scope.root}/durable/projects/demo/c-build.md`;
      const names = {kind: 'durable', project: 'demo', topic: 'C++ build'} as const;
      yield* seed(replaceUri, names, 'Use clang.');
      const stored = formatMemoryDocument(
        'MEMORY',
        {...NOTE, ...names, memoryId: 'tn_build', visibility: 'shared'},
        'Use clang.',
      );
      const propose = (topic: string, options: {readonly replaceUri?: string} = {}) =>
        prepareSharedMemoryProposal(
          config,
          scope,
          {
            bodyText: 'Use clang 20.',
            expectedContentHash: documentCallerContentHash(replaceUri, stored),
            metadata: {...NOTE, ...names, topic},
            ...options,
          },
          () => Effect.succeed(stored),
        );
      for (const topic of ['c-build', 'C++ build'])
        expect(yield* propose(topic, {replaceUri})).toMatchObject({
          _tag: 'document',
          memoryUri: replaceUri,
          metadata: {topic: 'C++ build'},
        });
      for (const refused of [yield* propose('c-build'), yield* propose('C# build', {replaceUri})])
        expect(refused).toMatchObject({_tag: 'answer', result: {isError: true}});
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a preference that cites one repository can change from another one', () =>
    Effect.gen(function* () {
      const {cli, mcp, repository} = yield* fixture;
      const swr = yield* repository('vercel', 'swr');
      const requests = yield* repository('psf', 'requests');
      const preference = {kind: 'preference', topic: 'commits'} as const;
      const saved = yield* mcp({...preference, callerCwd: swr, codeRefs: ['src/a.ts'], text: 'Short.'});
      const uri = String(saved.uri);
      expect(uri).toBe(`${ROOT}/preferences/commits.md`);
      expect(yield* mcp({...preference, callerCwd: requests, replaceUri: uri, text: 'Shorter.'})).toMatchObject({
        failed: false,
        uri,
      });
      yield* cli({...preference, callerCwd: swr, codeRefs: ['src/a.ts'], replace: uri, text: 'Short.'});
      expect(yield* cli({...preference, callerCwd: requests, replace: uri, text: 'Shorter.'})).toMatchObject({
        failed: false,
        uri,
      });
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the commands use the repository of the current directory', () =>
    Effect.gen(function* () {
      const {config, mcp, read, repository} = yield* fixture;
      const swr = yield* repository('vercel', 'swr');
      const requests = yield* repository('psf', 'requests');
      const system = yield* SystemInfo;
      const inDirectory = (cwd: string) =>
        Effect.provideService(
          SystemInfo,
          SystemInfo.of({...system, environment: () => ({...system.environment(), THREADNOTE_CALLER_CWD: cwd})}),
        );
      const saved = yield* captureConsole(
        runRememberFromCli(config, {kind: 'durable', text: 'Run tox.', topic: 'testing'}),
      ).pipe(inDirectory(requests));
      expect(saved.output).toContain(`${ROOT}/durable/projects/requests/testing.md`);

      const handoff = {kind: 'handoff', topic: 'release'};
      const cited = yield* mcp({...handoff, callerCwd: swr, codeRefs: ['src/a.ts'], text: 'swr: next is the tag.'});
      const refused = yield* runHandoff(config, {replace: String(cited.uri), topic: 'release'}).pipe(
        inDirectory(requests),
        Effect.flip,
      );
      expect(String(refused)).toContain('belongs to another repository (project "swr")');
      expect(yield* read(cited.uri)).toContain('swr: next is the tag.');
      // Without code links nothing tells the owner, but the handoff stays in its project.
      const plain = yield* mcp({...handoff, callerCwd: swr, text: 'swr: wait.', topic: 'plain'});
      yield* captureConsole(runHandoff(config, {replace: String(plain.uri), topic: 'plain'})).pipe(
        inDirectory(requests),
      );
      expect(yield* read(plain.uri)).toContain('project: swr');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a refused replacement leaves the reviewed candidate open', () =>
    Effect.gen(function* () {
      const {base, config, mcp, read} = yield* fixture;
      const text = 'Use the clang compiler with the shared cache for each build of the native module.';
      const plus = yield* mcp({callerCwd: base, project: 'demo', text, topic: 'C++ build'});
      const server = new EffectMcpServerAdapter('test', '0', '');
      registerCandidateMemoryTools(server, config);
      const review = (input: Readonly<Record<string, unknown>>) =>
        Effect.map(
          server.invokeTool('review_session_context', {
            decisions: [text],
            evidence: ['a'],
            outcome: 'Done',
            project: 'demo',
            ...input,
          }),
          ({structuredContent}) => Schema.decodeUnknownSync(REVIEW)(structuredContent),
        );
      const {candidates, reviewId, revision} = yield* review({task: 'Build', topic: 'C# build'});
      const decide = (input: Readonly<Record<string, unknown>>) =>
        server.invokeTool('apply_memory_candidates', {
          candidateId: candidates[0].candidateId,
          reviewId,
          revision,
          ...input,
        });
      const applied = yield* decide({
        action: 'approve',
        allowDestructiveReplacement: true,
        approved: true,
        operation: 'replace',
        replaceUri: plus.uri,
      });
      expect(applied.isError).toBe(true);
      expect(JSON.stringify(applied.content)).toContain('is another note');
      expect(yield* read(plus.uri)).toContain('topic: C++ build');
      expect((yield* decide({action: 'reject'})).isError).not.toBe(true);

      // Without a topic, each task has its own one.
      const [billing, auth] = yield* Effect.forEach(['請求', '認証'], task => review({task}));
      expect(billing.candidates[0].topic).toBe('請求');
      expect(auth.candidates[0].topic).toBe('認証');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
