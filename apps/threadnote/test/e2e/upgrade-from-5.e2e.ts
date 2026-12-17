import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {existsSync} from '@threadnote/testing/node-fs';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {bytesSha256, executeUpgradeCommand as execute} from '../helpers/model-setup-upgrade.js';

// CI gives the published archive. A local run needs the same two archives: the old one and the packed candidate.
const oldArchive = process.env.THREADNOTE_UPGRADE_FROM_5_ARCHIVE;
const candidateArchive = process.env.THREADNOTE_UPGRADE_CANDIDATE_ARCHIVE ?? '';
const OLD_VERSION = '5.5.2';
const OLD_ARCHIVE_SHA256 = '88e8265537443b438d65c77f0b2f98b1e013e28de7a28f53c377a26e50106cae';
const ARTIFACT = 'threadnote-darwin-arm64.tar.gz';
const NOTE = 'The demo service keeps its cache for ten minutes.';
const RECORD = 'workflow-demo-source.md';
const TEST_TIMEOUT = 1_500_000;

describe.skipIf(oldArchive === undefined)('update from the published Threadnote 5', () => {
  let root: string;
  let home: string;
  let version: string;
  let server: ReturnType<typeof Bun.serve>;

  const installRoot = () => join(home, '.local', 'share', 'threadnote');
  const environment = () => ({
    HOME: home,
    LANG: 'en_US.UTF-8',
    PATH: `${join(home, '.local', 'bin')}:/usr/bin:/bin:/usr/sbin:/sbin`,
    THREADNOTE_ALLOW_UNTRUSTED_RELEASE_SOURCE: '1',
    THREADNOTE_INSTALL_ROOT: installRoot(),
    THREADNOTE_MODEL_SETUP: 'off',
    THREADNOTE_NO_UPDATE_CHECK: '1',
    THREADNOTE_TELEMETRY: 'off',
    THREADNOTE_USER: 'tester',
    THREADNOTE_RELEASE_SOURCE: `http://127.0.0.1:${server.port}/releases`,
    TMPDIR: join(root, 'tmp'),
  });
  const run = async (executable: string, ...args: string[]) => {
    const result = await execute(executable, args, {
      cwd: home,
      env: environment(),
      maxBuffer: 8 * 1024 * 1024,
      timeout: 300_000,
    });
    return `${result.stdout}\n${result.stderr}`;
  };
  const threadnote = (...args: string[]) => run(join(home, '.local', 'bin', 'threadnote'), ...args);
  const activeVersion = async () =>
    JSON.parse(await readFile(join(installRoot(), 'active-release.json'), 'utf8')).version;
  const unpack = async (archive: string, name: string) => {
    const directory = join(installRoot(), 'versions', name);
    await mkdir(directory, {recursive: true, mode: 0o700});
    await execute('/usr/bin/tar', ['-xzf', archive, '-C', directory]);
    return join(directory, 'threadnote');
  };
  const recordPath = (folder: 'memories' | 'workflow-records') =>
    join(home, '.threadnote', 'data', 'local', 'user', 'tester', folder, 'durable', 'projects', 'demo', RECORD);
  const noteUri = 'threadnote://user/tester/memories/durable/projects/demo/cache.md';

  const expectCurrentAgent = async () => {
    const rule = await readFile(join(home, '.cursor', 'rules', 'threadnote.mdc'), 'utf8');
    expect(rule).not.toContain('inspect_code_graph');
    expect(await threadnote('doctor')).not.toContain('missing or stale');
    const {command, args, env} = JSON.parse(await readFile(join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers
      .threadnote;
    const client = new Client({name: 'upgrade-test', version: '1.0.0'});
    await client.connect(new StdioClientTransport({args, command, cwd: home, env: {...environment(), ...env}}));
    try {
      const names = EffectArray.map((await client.listTools()).tools, tool => tool.name);
      expect(names).toEqual(expect.arrayContaining(['context_brief', 'read_context', 'remember_context']));
      expect(names).not.toContain('inspect_code_graph');
      const read = await client.callTool({name: 'read_context', arguments: {uri: noteUri}});
      expect(JSON.stringify(read.content)).toContain(NOTE);
    } finally {
      await client.close();
    }
  };

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'threadnote-upgrade-5-')));
    await mkdir(join(root, 'tmp'), {recursive: true});
    expect(bytesSha256(await readFile(oldArchive!))).toBe(OLD_ARCHIVE_SHA256);
    const metadata = await execute('/usr/bin/tar', ['-xOzf', candidateArchive, './release.json']);
    version = JSON.parse(metadata.stdout).version;
    const archives = new Map([
      [version, candidateArchive],
      [OLD_VERSION, oldArchive!],
    ]);
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async request => {
        const url = new URL(request.url);
        if (url.pathname === '/releases')
          return Response.json(
            EffectArray.map([...archives.keys()], name => ({
              assets: EffectArray.map([ARTIFACT, `${ARTIFACT}.sha256`], asset => ({
                browser_download_url: `${url.origin}/${name}/${asset}`,
                name: asset,
              })),
              draft: false,
              immutable: true,
              prerelease: EffectString.includes('-')(name),
              tag_name: `v${name}`,
            })),
          );
        const [, name = '', asset] = EffectString.split('/')(url.pathname);
        const archive = archives.get(name);
        if (archive === undefined) return new Response('not found', {status: 404});
        return asset === ARTIFACT
          ? new Response(Bun.file(archive))
          : new Response(`${bytesSha256(await readFile(archive))}  ${ARTIFACT}\n`);
      },
    });
  });

  afterAll(async () => {
    await server?.stop(true);
    await rm(root, {force: true, recursive: true});
  });

  /** A new home with 5.5.2, one note, one workflow record and one Cursor connection. */
  const installFive = async (name: string) => {
    home = join(root, name);
    await mkdir(join(home, '.cursor'), {recursive: true});
    const old = await unpack(oldArchive!, OLD_VERSION);
    await run(old, 'install', '--no-model-setup');
    await threadnote('remember', '--project', 'demo', '--topic', 'cache', '--text', NOTE);
    await threadnote('mcp-install', 'cursor', '--toolset', 'core', '--apply');
    await mkdir(join(recordPath('memories'), '..'), {recursive: true});
    await writeFile(
      recordPath('memories'),
      EffectArray.join(
        [
          'MEMORY',
          'kind: durable',
          'status: active',
          'project: demo',
          'topic: workflow-demo-source',
          `source_session_id: native-v1-task-${EffectString.repeat(48)('a')}`,
          'source_agent_client: threadnote',
          '',
          'Body of a record.',
          '',
        ],
        '\n',
      ),
    );
  };

  it(
    'updates the agent when the installer runs over 5.5.2',
    async () => {
      await installFive('installer');
      // The installer scripts unpack the release and run its `install`.
      await run(await unpack(candidateArchive, version), 'install');
      expect(await activeVersion()).toBe(version);
      await expectCurrentAgent();
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps notes, updates the agent and moves workflow records with update',
    async () => {
      await installFive('update');
      expect(await threadnote('update', '--beta', '--yes')).toContain('Update complete.');
      expect(await activeVersion()).toBe(version);
      expect(existsSync(recordPath('workflow-records'))).toBe(true);
      expect(existsSync(recordPath('memories'))).toBe(false);
      await expectCurrentAgent();

      // Only a prerelease can go back with `update --stable`.
      if (!EffectString.includes('-')(version)) return;
      expect(await threadnote('update', '--stable', '--yes')).toContain('workflow record(s) back into memories');
      expect(await activeVersion()).toBe(OLD_VERSION);
      expect(existsSync(recordPath('memories'))).toBe(true);
      expect(await threadnote('read', noteUri)).toContain(NOTE);
    },
    TEST_TIMEOUT,
  );
});
