import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {teamMemoryScope} from '@threadnote/threadnote/team_memory_server/access';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  type TeamMemoryPerson,
  teamMemoryPersonIdentity,
} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {makeTeamMemoryWriter} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {CITED_FILE, citingMemory, makeCitedRepository} from '../helpers/team-memory-code-links.js';

const USER = 'code-link-user';
const HTTPS = 'https://git.example.test/team/app.git';
const SECRET = 'hunter2secret';
const CONFIG = {limits: DEFAULT_TEAM_MEMORY_LIMITS, shares: [{id: 'docs'}, {id: 'mobile'}]};
const person = (label: string, shares: TeamMemoryPerson['shares']) =>
  teamMemoryPersonIdentity(CONFIG, {}, {handoffs: 'none', label, shares});
const ALICE = person('alice', {docs: 'read', mobile: 'read'});
const BOB = person('bob', {mobile: 'read'});

/**
 * The recall tool of a server with two shares. The docs share has two memories that cite the file of the app. One cites
 * a function in it, and also the same path of another repository. A memory of the mobile share cites only the other
 * repository.
 */
const startCodeLinkServer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-code-links-'});
  const home = path.join(root, 'home');
  const app = yield* makeCitedRepository(root, 'app', HTTPS);
  const other = yield* makeCitedRepository(root, 'other', 'https://git.example.test/team/other.git');
  const store = Effect.fnUntraced(function* (share: string, topic: string, content: string) {
    const directory = path.join(home, `data/local/user/${USER}/memories/shared/${share}/durable/projects/demo`);
    yield* fs.makeDirectory(directory, {recursive: true});
    yield* fs.writeFileString(path.join(directory, `${topic}.md`), content);
  });
  const functionLinks = [...(yield* app.cite(`${CITED_FILE}#start`)), ...(yield* other.cite())];
  yield* store('docs', 'file-rule', citingMemory('file-rule', yield* app.cite()));
  yield* store('docs', 'function-rule', citingMemory('function-rule', functionLinks));
  yield* store('mobile', 'other-rule', citingMemory('other-rule', yield* other.cite()));
  const runtime = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    codeGraph: 'off' as const,
    manifestPath: path.join(home, 'seed-manifest.yaml'),
    user: USER,
  };
  yield* loadRecallIndexData(runtime, {includeInactive: false, validateNow: true});
  const registry = new EffectMcpServerRegistry();
  registerTeamMemoryTools(registry, runtime, {
    label: 'Team memory',
    resolve: identity => Effect.succeed(teamMemoryScope(CONFIG, USER, identity)),
    writer: yield* makeTeamMemoryWriter({
      batchWindowMilliseconds: 0,
      metrics: makeTeamMemoryMetrics(),
      runtime,
      shares: [],
    }),
  });
  const recall = (args: Readonly<Record<string, unknown>>, identity = ALICE) =>
    Effect.map(
      registry.invokeTool(
        'recall_context',
        {codeRefs: CITED_FILE, project: 'demo', repository: HTTPS, ...args},
        {identity, transport: 'http'},
      ),
      result => {
        const text = JSON.stringify(result);
        return {
          isError: result.isError === true,
          text,
          topics: EffectArray.filter(['file-rule', 'function-rule', 'other-rule'], topic =>
            EffectString.includes(`${topic}.md`)(text),
          ),
        };
      },
    );
  return {app, recall};
});

describe('team memory code links', () => {
  effectIt.effect('a repository address and a path find the memories that cite the file, with an unchecked label', () =>
    Effect.gen(function* () {
      const {app, recall} = yield* startCodeLinkServer;
      for (const repository of [HTTPS, 'git@git.example.test:team/app.git'])
        expect((yield* recall({repository})).topics, repository).toEqual(['file-rule', 'function-rule']);
      // The name of a function is only text, so a function that does not exist finds the file as well.
      expect((yield* recall({codeRefs: [`${CITED_FILE}#gone`]})).topics).toEqual(['file-rule', 'function-rule']);
      expect((yield* recall({repository: 'https://git.example.test/team/other.git'})).topics).toEqual([
        'function-rule',
        'other-rule',
      ]);
      expect((yield* recall({repository: 'https://git.example.test/team/unknown.git'})).topics).toEqual([]);
      expect((yield* recall({codeRefs: 'src/unknown.ts'})).topics).toEqual([]);

      const {text} = yield* recall({});
      expect(
        EffectString.split(`not checked by the server: ${CITED_FILE}, commit ${app.commit}, file hash ${app.fileHash}`)(
          text,
        ),
      ).toHaveLength(3);
      const link = {commit: app.commit, fileHash: app.fileHash, path: CITED_FILE, status: 'not-checked'};
      const dual = (yield* recall({responseFormat: 'dual'})).text;
      expect(EffectString.split(`"codeLinks":[${JSON.stringify(link)}]`)(dual)).toHaveLength(3);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('a person without the right for the share gets the answer of a path without a memory', () =>
    Effect.gen(function* () {
      const {recall} = yield* startCodeLinkServer;
      for (const args of [{}, {responseFormat: 'dual'}, {query: 'rule of the session file'}]) {
        const refused = yield* recall(args, BOB);
        expect(refused).toEqual(yield* recall({...args, codeRefs: 'src/unknown.ts'}, BOB));
        expect(refused.isError).toBe(false);
        expect(refused.topics).not.toContain('file-rule');
        expect((yield* recall(args)).topics).toContain('file-rule');
      }
      const share = (team: string) => recall({team}, BOB);
      expect((yield* share('docs')).text).toBe((yield* share('unknown')).text);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('an unsafe path and an address that is not a plain remote are refused without a copy of them', () =>
    Effect.gen(function* () {
      const {recall} = yield* startCodeLinkServer;
      for (const args of [
        ...EffectArray.map(
          [
            `https://alice:${SECRET}@git.example.test/team/app.git`,
            `https://${SECRET}@git.example.test/team/app.git`,
            `ssh://git:${SECRET}@git.example.test/team/app.git`,
            `git:${SECRET}@git.example.test:team/app.git`,
            `${HTTPS}?token=${SECRET}`,
            `${HTTPS}#${SECRET}`,
            `git@git.example.test:team/app.git?token=${SECRET}`,
            `file:///home/${SECRET}/app`,
            `/home/${SECRET}/app`,
            `../${SECRET}/app`,
            `C:\\${SECRET}\\app`,
            `https://git.example.test/${EffectString.repeat(160_000)('/')}${SECRET}`,
            '',
          ],
          repository => ({repository}),
        ),
        ...EffectArray.map(
          [
            `/etc/${SECRET}`,
            `../${SECRET}`,
            `src/../${SECRET}`,
            `src/..#${SECRET}`,
            `https://alice:${SECRET}@git.example.test/a.ts`,
            `cgs_${EffectString.repeat(32)('a')}`,
            `cgr_${SECRET}`,
          ],
          codeRefs => ({codeRefs}),
        ),
      ]) {
        const refused = yield* recall(args);
        expect(refused.isError, JSON.stringify(args)).toBe(true);
        expect(refused.text).not.toContain(SECRET);
      }
      expect((yield* recall({codeRefs: [], query: 'session'})).isError).toBe(true);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );
});
