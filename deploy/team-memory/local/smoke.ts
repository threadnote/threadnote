/**
 * Smoke of the local team memory replica. It drives MCP over HTTP like an MCP gateway (stateless 2026-07-28, no
 * session) and records PASS or FAIL for each scenario, with the RFC section it checks.
 *
 *   bun deploy/team-memory/local/build-release.ts   # once per commit
 *   bun deploy/team-memory/local/smoke.ts [--keep] [--skip-build] [--only single|scaled]
 *
 * It builds the image from the release archive, runs the single server (one `all` pod) and the scaled deployment (one
 * writer, two readers), and removes the containers and volumes of the compose project at the end unless `--keep` is
 * given. Results go to stdout and to `$THREADNOTE_REPLICA_WORK/smoke-results.json`.
 */
import {S3Client} from 'bun';
import {mkdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const here = import.meta.dir;
const root = resolve(here, '../../..');
const work = resolve(process.env.THREADNOTE_REPLICA_WORK ?? join(tmpdir(), 'threadnote-team-memory-replica'));
const releaseDir = join(work, 'release');
const keep = process.argv.includes('--keep');
const skipBuild = process.argv.includes('--skip-build');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : undefined;
const GATEWAY = `http://127.0.0.1:${process.env.REPLICA_GATEWAY_PORT ?? '18080'}`;
const PROMETHEUS = `http://127.0.0.1:${process.env.REPLICA_PROMETHEUS_PORT ?? '19090'}`;
const VERSION = JSON.parse(await Bun.file(join(root, 'package.json')).text()).version as string;
const BOT = 'threadnote-replica[bot] <1+threadnote-replica[bot]@users.noreply.github.com>';
const RUN = Date.now().toString(36);
const USER_AGENT = 'cursor-agent/replica';
const BUCKET_PREFIX = 'replica/';
/** The rules of the minimum agent contract, as the markers of `teamMemoryContractText` in the server. */
const CONTRACT_MARKERS = [
  'recall-at-start',
  'recall-on-new-area',
  'recall-before-decision',
  'save-decisions',
  'handoff-at-end',
  'pass-project',
  'share-for-new-project',
];
/** Every label that a metric may carry. A new one needs a look: no label may hold a URI, a project or memory text. */
const METRIC_LABELS = ['le', 'push_result', 'reason', 'result', 'route', 'share', 'status_class', 'tool'];

type Fields = Record<string, unknown>;
interface Result {
  readonly id: string;
  readonly rfc: string;
  readonly status: 'PASS' | 'FAIL' | 'GAP';
  readonly evidence: string;
  readonly seconds: number;
}
const results: Result[] = [];
const started = Date.now();

// ---------------------------------------------------------------------------------------------------------------
// Process helpers, each with a time bound and a bounded output.

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}
const run = async (
  cmd: readonly string[],
  options: {timeoutMs?: number; input?: string; env?: Fields; cwd?: string; maxOut?: number} = {},
) => {
  const child = Bun.spawn([...cmd], {
    cwd: options.cwd ?? here,
    env: {...process.env, ...(options.env as Record<string, string>)},
    stdin: options.input === undefined ? 'ignore' : new TextEncoder().encode(options.input),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 120_000);
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  return {code, out: out.slice(-(options.maxOut ?? 200_000)), err: err.slice(-20_000)} satisfies Run;
};
const must = async (cmd: readonly string[], options?: Parameters<typeof run>[1]) => {
  const result = await run(cmd, options);
  if (result.code !== 0)
    throw new Error(`exit ${result.code}: ${(result.err || result.out).slice(-600)} [${cmd.slice(0, 6).join(' ')}]`);
  return result.out;
};
let composeEnv: Fields = {};
const compose = (args: readonly string[], options: Parameters<typeof run>[1] = {}) =>
  run(['docker', 'compose', '--profile', 'single', '--profile', 'scaled', '--profile', 'scaled-late', ...args], {
    ...options,
    env: {...composeEnv, ...options.env},
  });
const composeMust = async (args: readonly string[], options: Parameters<typeof run>[1] = {}) => {
  const result = await compose(args, options);
  if (result.code !== 0)
    throw new Error(
      `exit ${result.code}: ${(result.err || result.out).slice(-600)} [docker compose ${args.slice(0, 6).join(' ')}]`,
    );
  return result.out;
};
/** A shell command in the git server, as the `git` user that owns the bare repositories. */
const onGitServer = (script: string) => composeMust(['exec', '-T', '-u', 'git', 'gitserver', 'sh', '-ec', script]);
/** A root shell over the init volumes, for operator actions on secrets (a kubelet secret update, a key removal). */
const asOperator = (script: string) =>
  composeMust([
    'run',
    '--rm',
    '--no-deps',
    '-T',
    '--entrypoint',
    'sh',
    'init',
    '-ec',
    `git config --global --add safe.directory '*'; ${script}`,
  ]);

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const eventually = async <A>(
  what: string,
  probe: () => Promise<A | undefined>,
  timeoutMs = 60_000,
  intervalMs = 1000,
): Promise<A> => {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${last ? `: ${String(last)}` : ''}`);
};

/** `knownGap` names a product gap that the replica found and that is not fixed yet: its failure is GAP, not FAIL. */
const scenario = async (id: string, rfc: string, body: () => Promise<string>, knownGap?: string) => {
  const begin = Date.now();
  let status: Result['status'] = 'PASS';
  let evidence: string;
  try {
    evidence = await body();
  } catch (error) {
    status = knownGap === undefined ? 'FAIL' : 'GAP';
    evidence = `${knownGap === undefined ? '' : `${knownGap} `}${error instanceof Error ? error.message : String(error)}`;
  }
  const seconds = Math.round((Date.now() - begin) / 100) / 10;
  results.push({evidence: evidence.replace(/\s+/gu, ' ').slice(0, 400), id, rfc, seconds, status});
  console.log(`${status} ${id} (${seconds}s) [${rfc}] ${evidence.replace(/\s+/gu, ' ').slice(0, 300)}`);
};
const check = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

// ---------------------------------------------------------------------------------------------------------------
// HTTP and MCP helpers.

const portOf = async (service: string, port: number) => {
  const out = (await composeMust(['port', service, String(port)])).trim();
  return `http://${out.replace('0.0.0.0', '127.0.0.1')}`;
};
let bearer = '';
let readOnlyBearer = '';
const http = async (url: string, init: RequestInit & {timeoutMs?: number} = {}) => {
  const response = await fetch(url, {...init, signal: AbortSignal.timeout(init.timeoutMs ?? 30_000)});
  return {body: await response.text(), headers: response.headers, status: response.status};
};
const STATELESS_META = {
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': {name: 'mcp-gateway-replica', version: '1.0.0'},
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
};
const jsonRpc = (body: string): Fields => {
  const trimmed = body.trim();
  const data =
    trimmed.startsWith('event:') || trimmed.startsWith('data:')
      ? trimmed
          .split('\n')
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5))
          .join('')
      : trimmed;
  return JSON.parse(data) as Fields;
};
interface Mcp {
  readonly status: number;
  readonly body: string;
  readonly rpc: Fields;
  readonly result: Fields;
  readonly structured: Fields;
  readonly text: string;
  readonly ms: number;
}
/**
 * One stateless MCP call. Through the gateway (default), the gateway adds the bearer token; direct calls send it.
 * `readOnly` takes the gateway route with the token that allows no writes. `token` replaces the token of a direct call.
 */
const mcp = async (
  method: string,
  params: Fields,
  options: {
    url?: string;
    name?: string;
    readOnly?: boolean;
    requestId?: string;
    timeoutMs?: number;
    token?: string;
  } = {},
): Promise<Mcp> => {
  const direct = options.url !== undefined;
  const begin = Date.now();
  const response = await http(`${options.url ?? `${GATEWAY}${options.readOnly ? '/read-only' : ''}`}/mcp`, {
    body: JSON.stringify({id: 1, jsonrpc: '2.0', method, params: {...params, _meta: STATELESS_META}}),
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-method': method,
      'mcp-protocol-version': '2026-07-28',
      'user-agent': USER_AGENT,
      ...(options.name === undefined ? {} : {'mcp-name': options.name}),
      ...(options.requestId === undefined ? {} : {'x-request-id': options.requestId}),
      ...(direct ? {authorization: `Bearer ${options.token ?? bearer}`, 'x-forwarded-user-agent': USER_AGENT} : {}),
    },
    method: 'POST',
    timeoutMs: options.timeoutMs ?? 75_000,
  });
  let rpc: Fields = {};
  try {
    rpc = jsonRpc(response.body);
  } catch {
    rpc = {};
  }
  const result = (rpc.result ?? {}) as Fields;
  return {
    body: response.body,
    ms: Date.now() - begin,
    result,
    rpc,
    status: response.status,
    structured: (result.structuredContent ?? {}) as Fields,
    text: JSON.stringify(result.content ?? rpc.error ?? response.body),
  };
};
const tool = (name: string, args: Fields, options: Parameters<typeof mcp>[2] = {}) =>
  mcp('tools/call', {arguments: args, name}, {...options, name});

const metricsOf = async (base: string) =>
  (await http(`${base}/metrics`, {headers: {authorization: `Bearer ${bearer}`}})).body;
const metricValue = (text: string, name: string, ...labels: readonly string[]) => {
  const line = text.split('\n').find(entry => entry.startsWith(name) && labels.every(label => entry.includes(label)));
  return line === undefined ? undefined : Number(line.split(' ').at(-1));
};
/** The labels of a metrics text that have an unknown name, or a value with one of these texts. */
const metricLabelLeaks = (text: string, privateTexts: readonly string[]) =>
  text
    .split('\n')
    .filter(line => !line.startsWith('#'))
    .flatMap(line => [...line.matchAll(/([a-zA-Z_]\w*)="((?:[^"\\]|\\.)*)"/gu)])
    .filter(
      ([, name = '', value = '']) =>
        !METRIC_LABELS.includes(name) || ['threadnote://', '/', ...privateTexts].some(entry => value.includes(entry)),
    )
    .map(([label]) => label);
/** The log text of these services, and its structured lines of one event. */
const serverLog = async (...services: readonly string[]) => {
  const text = await composeMust(['logs', '--no-color', '--no-log-prefix', ...services], {
    maxOut: Number.POSITIVE_INFINITY,
  });
  const events = (event: string) =>
    text.split('\n').flatMap(line => {
      try {
        const parsed: unknown = JSON.parse(line);
        return typeof parsed === 'object' && parsed !== null && (parsed as Fields).event === event
          ? [parsed as Fields]
          : [];
      } catch {
        return [];
      }
    });
  return {events, text};
};
/** The contract markers that the descriptions of the two main tools miss. */
const missingContractMarkers = (listed: Mcp) =>
  ['recall_context', 'remember_context'].flatMap(name => {
    const description = String(
      ((listed.result.tools ?? []) as Fields[]).find(entry => entry.name === name)?.description,
    );
    return CONTRACT_MARKERS.filter(marker => !description.includes(`[${marker}]`)).map(marker => `${name}:${marker}`);
  });
const shareHealth = async (base: string) => {
  const response = await http(`${base}/healthz/shares`, {headers: {authorization: `Bearer ${bearer}`}});
  return JSON.parse(response.body) as Fields;
};
const healthOf = (health: Fields, share: string) => {
  const shares = (health.shares ?? []) as Fields[];
  return shares.find(entry => entry.share === share || entry.id === share) ?? {};
};
const waitReady = (base: string, timeoutMs = 240_000) =>
  eventually(
    `${base}/readyz`,
    async () => ((await http(`${base}/readyz`)).status === 200 ? true : undefined),
    timeoutMs,
  );

let s3: S3Client;
const objectKeys = async (prefix: string) => {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await s3.list({prefix: `${BUCKET_PREFIX}${prefix}`, ...(token ? {continuationToken: token} : {})});
    for (const entry of page.contents ?? []) keys.push(entry.key);
    token = page.isTruncated ? page.nextContinuationToken : undefined;
  } while (token);
  return keys;
};
const latestSnapshotSequence = async () => {
  const manifests = (await objectKeys('snapshots/')).filter(key => key.endsWith('.json'));
  const sequences = await Promise.all(
    manifests.map(async key => Number((JSON.parse(await s3.file(key).text()) as Fields).sequence ?? -1)),
  );
  return sequences.length === 0 ? -1 : Math.max(...sequences);
};

/** The objects of the bucket whose content, also inside gzip, holds one of these texts. */
const objectsWith = async (texts: readonly string[]) => {
  const found: string[] = [];
  for (const key of await objectKeys('')) {
    const object = s3.file(key);
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = await object.bytes();
    } catch (error) {
      // The writer can remove an object between the list and the read.
      if (await object.exists()) throw error;
      continue;
    }
    const content = new TextDecoder().decode(bytes[0] === 0x1f && bytes[1] === 0x8b ? Bun.gunzipSync(bytes) : bytes);
    if (texts.some(text => content.includes(text))) found.push(key);
  }
  return found;
};

/** A file on `main` of a bare repository of the git server; it fails when the file is not there. */
const remoteFile = (repo: string, path: string) =>
  onGitServer(`git -C /srv/git/${repo}-memory.git show 'main:${path}'`);
const grepTexts = (texts: readonly string[]) => texts.map(text => `-e '${text}'`).join(' ');
/** How many lines of all objects that a ref of a bare repository reaches hold one of these texts. */
const remoteHistoryLines = async (repo: string, texts: readonly string[]) =>
  Number(
    await onGitServer(
      `cd /srv/git/${repo}-memory.git; git rev-list --objects --no-object-names --all > /tmp/smoke-ids; git cat-file --batch < /tmp/smoke-ids > /tmp/smoke-objects; grep -cF ${grepTexts(texts)} /tmp/smoke-objects || [ $? -eq 1 ]`,
    ),
  );
/** The files of the writer volume that hold one of these texts. A file that goes during the scan starts it again. */
const volumeFilesWith = async (texts: readonly string[]) =>
  (
    await eventually('a complete scan of the writer volume', async () => ({
      out: await composeMust([
        ...['exec', '-T', 'writer', 'sh', '-ec'],
        `grep -rlF ${grepTexts(texts)} /var/lib/threadnote || [ $? -eq 1 ]`,
      ]),
    }))
  ).out
    .split('\n')
    .filter(line => line !== '');
/** Runs a purge in the writer container, as an operator does, and waits for its end. */
const purge = async (target: string, reason: string) => {
  const admin = async (...args: readonly string[]) => {
    const out = await composeMust(['exec', '-T', 'writer', 'threadnote', 'serve', 'admin', ...args]);
    return JSON.parse(out.slice(out.indexOf('{'))) as Fields;
  };
  const id = String((await admin('purge', target, '--reason', reason, '--yes')).id);
  return eventually(
    `the end of purge ${id}`,
    async () => {
      const status = await admin('purge-status', id);
      return ['failed', 'partial', 'success'].includes(String(status.state)) ? status : undefined;
    },
    300_000,
    3000,
  );
};
const writeStatus = async (operationId: string, options: Parameters<typeof mcp>[2] = {}) =>
  (await tool('memory_write_status', {operationId}, options)).structured;
const waitPushed = (operationId: string, timeoutMs = 90_000, options: Parameters<typeof mcp>[2] = {}) =>
  eventually(
    `push of ${operationId}`,
    async () => ((await writeStatus(operationId, options)).state === 'pushed' ? true : undefined),
    timeoutMs,
    2000,
  );

// ---------------------------------------------------------------------------------------------------------------
// Setup.

const archive = async () => {
  const arch = (await must(['docker', 'info', '--format', '{{.Architecture}}'])).trim();
  const name = `threadnote-linux-${arch === 'aarch64' || arch === 'arm64' ? 'arm64' : 'x64'}.tar.gz`;
  const sha = (await Bun.file(join(releaseDir, `${name}.sha256`)).text()).split(' ')[0] ?? '';
  return {name, sha};
};
const buildImage = async () => {
  const {sha} = await archive();
  /** An image build from the local release archive with this release checksum. */
  const build = (releaseSha: string, tag?: string) =>
    run(
      [
        'docker',
        'build',
        '--progress=plain',
        '-f',
        'deploy/team-memory/Dockerfile',
        '--build-context',
        `local-release=${releaseDir}`,
        '--build-arg',
        `THREADNOTE_VERSION=${VERSION}`,
        '--build-arg',
        `THREADNOTE_RELEASE_SHA256=${releaseSha}`,
        '--build-arg',
        'THREADNOTE_GIT_APP_SLUG=threadnote-replica',
        '--build-arg',
        'THREADNOTE_GIT_APP_ID=1',
        ...(tag === undefined ? [] : ['-t', tag]),
        '.',
      ],
      {cwd: root, timeoutMs: 1_200_000},
    );
  await scenario('image-build', 'Deployment; Upgrades (binary and model, checksums verified)', async () => {
    const built = await build(sha, 'threadnote-team-memory:replica');
    check(built.code === 0, `image build failed: ${built.err.slice(-2000)}`);
    const wrong = await build('0'.repeat(64));
    const refused = wrong.code !== 0 && /FAILED|did NOT match/u.test(wrong.err + wrong.out);
    const id = (await must(['docker', 'run', '--rm', '--entrypoint', 'id', 'threadnote-team-memory:replica'])).trim();
    const gitconfig = await must([
      'docker',
      'run',
      '--rm',
      '--entrypoint',
      'git',
      'threadnote-team-memory:replica',
      'config',
      '--system',
      'user.email',
    ]);
    check(refused, 'a wrong release checksum was not refused');
    check(id.startsWith('uid=10001'), `image user is ${id}`);
    check(gitconfig.trim() === '1+threadnote-replica[bot]@users.noreply.github.com', `bot email ${gitconfig}`);
    return `built from the local release archive (sha256 ${sha.slice(0, 12)}); model check passed; wrong sha256 refused; ${id.split(' ')[0]}; bot email ${gitconfig.trim()}`;
  });
};

const upShape = async (shape: 'single' | 'scaled') => {
  await compose(['down', '-v', '--remove-orphans'], {timeoutMs: 180_000});
  composeEnv =
    shape === 'single'
      ? {GATEWAY_UPSTREAMS: 'server writer:8080 resolve;'}
      : {GATEWAY_UPSTREAMS: 'server reader-a:8080 resolve; server reader-b:8080 resolve;'};
  await must(['docker', 'compose', 'build', 'init'], {timeoutMs: 600_000});
  const services =
    shape === 'single'
      ? ['issuer', 'writer', 'gateway', 'prometheus']
      : ['issuer', 'writer', 'reader-a', 'reader-b', 'gateway', 'prometheus'];
  await composeMust(['up', '-d', ...services], {timeoutMs: 600_000});
  const tokenOf = async (file: string) =>
    (await composeMust(['exec', '-T', 'writer', 'cat', `/var/run/secrets/threadnote/bearer/${file}`])).trim();
  bearer = await tokenOf('token');
  readOnlyBearer = await tokenOf('read-only');
  // The gateway resolves its upstreams again every 2 seconds; wait until it reaches a pod.
  await eventually(
    'the gateway to reach the server',
    async () => ((await mcp('tools/list', {})).status === 200 ? true : undefined),
    300_000,
    2000,
  );
  s3 = new S3Client({
    accessKeyId: 'replica-access-key',
    bucket: 'threadnote-team-memory',
    endpoint: await portOf('s3', 8333),
    region: 'us-east-1',
    secretAccessKey: 'replica-secret-key',
  });
};

// ---------------------------------------------------------------------------------------------------------------
// Personal tokens. The gateway sends its own token, so a person calls a pod directly.

const personalToken = async (subject: string, audience?: string) => {
  const query = new URLSearchParams({subject, ...(audience === undefined ? {} : {audience})});
  const answer = await http(`${await portOf('issuer', 9000)}/token?${query}`, {method: 'POST'});
  check(answer.status === 200, `the test issuer answered ${answer.status}`);
  return answer.body;
};
/** The rights of the two people of `init.sh` on each pod: Alice writes to threadnote, and Bob only reads platform. */
const personalIdentity = async (shape: string, pods: readonly (readonly [string, string])[]) => {
  const [alice, bob] = [await personalToken('replica|alice-subject'), await personalToken('replica|bob-subject')];
  const wrong = [
    ['another audience', await personalToken('replica|alice-subject', 'another-audience')],
    ['a changed signature', `${alice.slice(0, -8)}AAAAAAAA`],
  ] as const;
  const [, entry = ''] = pods.at(-1) ?? [];
  const word = `tamarind-${shape}-${RUN}`;
  const write = {project: 'threadnote', text: `Alice keeps the ${word} rule.`, topic: `personal-${shape}-${RUN}`};
  const durable = {...write, kind: 'durable', share: 'threadnote'};
  const written = await tool('remember_context', durable, {token: alice, url: entry});
  check(written.structured.operationId, `write of Alice: ${written.text.slice(0, 200)}`);
  const handoff = await tool('remember_context', {...write, kind: 'handoff'}, {token: alice, url: entry});
  check(handoff.structured.operationId, `handoff of Alice: ${handoff.text.slice(0, 200)}`);
  await waitPushed(String(written.structured.operationId), 90_000, {token: alice, url: entry});
  const file = await remoteFile('threadnote', `durable/projects/threadnote/${write.topic}.md`);
  check(
    file.includes(`source_agent_client: person:alice;unverified:${USER_AGENT}`),
    'the memory has no label of Alice',
  );
  const minSequence = Number(handoff.structured.sequence);
  for (const [pod, url] of pods) {
    const asAlice = {token: alice, url};
    const asBob = {token: bob, url};
    const query = {minSequence, project: 'threadnote', query: `${word} rule`};
    const found = await tool('recall_context', query, asAlice);
    check(found.text.includes(write.topic), `recall of Alice on ${pod}: ${found.text.slice(0, 200)}`);
    const own = await tool('recall_context', {project: 'payments', query: 'deploy window UTC'}, asBob);
    check(own.text.includes('deploy-window'), `recall of Bob on ${pod}: ${own.text.slice(0, 200)}`);
    const hidden = [
      await tool('recall_context', {...query, handoffScope: write.topic}, asBob),
      await tool('read_context', {minSequence, uri: written.structured.memoryUri}, asBob),
      await tool('read_context', {minSequence, uri: handoff.structured.memoryUri}, asBob),
      await tool('list_context', {}, asBob),
    ];
    check(
      hidden.every(value => value.status === 200 && !value.body.includes(word) && !value.body.includes('Alice')),
      `Bob found a memory of Alice on ${pod}`,
    );
    for (const operation of [written, handoff]) {
      const status = await writeStatus(String(operation.structured.operationId), asBob);
      check(status.failureCode === 'unknown-operation', `write status of Bob on ${pod}: ${JSON.stringify(status)}`);
    }
    const refused = await tool('remember_context', {...durable, share: 'platform'}, asBob);
    check(
      refused.structured.failureCode === 'token-read-only',
      `write of Bob on ${pod}: ${refused.text.slice(0, 200)}`,
    );
    for (const route of ['/metrics', '/healthz/shares']) {
      const answer = await http(`${url}${route}`, {headers: {authorization: `Bearer ${bob}`}});
      check(answer.status === 403, `${route} of Bob on ${pod} answered ${answer.status}`);
    }
    const metadata = await http(`${url}/.well-known/oauth-protected-resource/mcp`);
    check(
      metadata.status === 200 && JSON.parse(metadata.body).resource === 'http://team-memory.replica.test/mcp',
      `resource metadata of ${pod}: ${metadata.status} ${metadata.body.slice(0, 200)}`,
    );
    for (const [name, token] of wrong) {
      const answer = await http(`${url}/mcp`, {headers: {authorization: `Bearer ${token}`}, method: 'POST'});
      check(
        answer.status === 401 &&
          (answer.headers.get('www-authenticate') ?? '').includes(
            'http://team-memory.replica.test/.well-known/oauth-protected-resource/mcp',
          ),
        `a token with ${name} on ${pod} answered ${answer.status}`,
      );
    }
    const metrics = await metricsOf(url);
    check(!/alice|bob/iu.test(metrics), `the metrics of ${pod} name a person`);
  }
  const log = await serverLog(...(shape === 'single' ? ['writer'] : ['writer', 'reader-a', 'reader-b']));
  const held = ['alice-subject', 'bob-subject', 'mail.example.invalid', alice, bob].filter(text =>
    log.text.includes(text),
  );
  check(held.length === 0, `the logs hold ${held.length} subjects, email addresses or tokens`);
  check(
    log.events('mcp-request').some(line => line.token === 'bob'),
    'the request log has no label of Bob',
  );
  return `on ${pods.map(([pod]) => pod).join(', ')}: Alice writes, reads and gets her label in the memory; Bob reads only platform, gets unknown-operation, token-read-only and 403; a wrong token gets 401 with the metadata address; no subject, email or token in the logs`;
};

/** Dana of `init.sh` may only propose to platform. A person merges the branch in the local Git server, without a PR. */
const proposals = async (shape: string, writer: string, entry: string) => {
  const dana = await personalToken('replica|dana-subject');
  const asDana = {token: dana, url: entry};
  const branches = () =>
    onGitServer(
      `git -C /srv/git/platform-memory.git for-each-ref '--format=%(refname:short) %(objectname)' refs/heads/threadnote`,
    ).then(listed => listed.trim().split('\n').filter(Boolean).sort());
  const main = () => onGitServer('git -C /srv/git/platform-memory.git rev-parse main');
  const word = `rosewood-${shape}-${RUN}`;
  const write = {
    kind: 'durable',
    project: 'payments',
    share: 'platform',
    text: `Payments keeps the ${word} rule.`,
    topic: `proposal-${shape}-${RUN}`,
  };
  const file = `durable/projects/payments/${write.topic}.md`;
  const before = await main();
  const receipt = await tool('remember_context', write, asDana);
  const {branch, state} = receipt.structured;
  check(
    state === 'proposed' &&
      receipt.structured.share === 'platform' &&
      /^threadnote\/proposal\/\w+$/u.test(String(branch)),
    `proposal of Dana: ${receipt.text.slice(0, 200)} ${JSON.stringify(receipt.structured)}`,
  );
  const repeated = await tool('remember_context', write, asDana);
  check(repeated.structured.branch === branch, `the same proposal again: ${JSON.stringify(repeated.structured)}`);
  const open = await branches();
  check(open.length === 1 && open[0]?.split(' ')[0] === branch, `the remote has the branches ${open.join(', ')}`);
  const changed = await onGitServer(
    `git -C /srv/git/platform-memory.git diff --name-status main '${String(branch)}'; git -C /srv/git/platform-memory.git log -1 '--format=%an <%ae>' '${String(branch)}'`,
  );
  check(changed.trim() === `A\t${file}\n${BOT}`, `the proposal changed: ${changed}`);
  check((await main()) === before, 'the proposal moved the share branch');
  const query = {project: 'payments', query: `${word} rule`};
  const early = await tool('recall_context', query, asDana);
  check(early.status === 200 && !early.text.includes(write.topic), 'recall has the memory before the merge');
  const handoff = await tool('remember_context', {...write, kind: 'handoff', share: undefined}, asDana);
  check(handoff.structured.failureCode === 'token-read-only', `handoff of Dana: ${handoff.text.slice(0, 200)}`);

  await onGitServer(
    `w=$(mktemp -d); git clone -q /srv/git/platform-memory.git "$w"; ` +
      `git -C "$w" -c user.name=reviewer -c user.email=reviewer@example.invalid merge -q --no-ff -m 'Merge a proposal' 'origin/${String(branch)}'; ` +
      `git -C "$w" push -q origin HEAD:main; rm -rf "$w"`,
  );
  const notify = await http(`${writer}/notifications/share-published`, {
    body: JSON.stringify({share: 'platform'}),
    method: 'POST',
  });
  check(notify.status === 202, `notification answered ${notify.status}`);
  await eventually('recall of the merged proposal', async () =>
    (await tool('recall_context', query, asDana)).text.includes(write.topic) ? true : undefined,
  );
  await eventually('the deletion of the merged branch', async () =>
    (await branches()).length === 0 ? true : undefined,
  );
  const merged = await remoteFile('platform', file);
  check(merged.includes(`source_agent_client: person:dana;`), 'the memory has no label of Dana');
  const log = await serverLog(...(shape === 'single' ? ['writer'] : ['writer', 'reader-a', 'reader-b']));
  const held = ['dana-subject', dana, word, write.topic].filter(text => log.text.includes(text));
  check(held.length === 0, `the logs hold ${held.length} private texts of the proposal`);
  return `Dana proposes with a personal token: one branch with one file by the bot, the same branch for a repeat, main and recall unchanged, a handoff is refused; after a merge in the Git server recall returns the memory and the server deleted the branch; no subject, token or text in the logs`;
};

// ---------------------------------------------------------------------------------------------------------------
// Single server: one `all` pod behind the gateway.

const single = async () => {
  await upShape('single');
  let writer = await portOf('writer', 8080);
  const project = 'threadnote';
  const topic = `replica-smoke-${RUN}`;
  let receipt: Fields = {};

  await scenario('single-health', 'Observability; single-server readiness (guide: Health and alerts)', async () => {
    await eventually(
      '/healthz',
      async () => ((await http(`${writer}/healthz`)).status === 200 ? true : undefined),
      120_000,
    );
    await waitReady(writer);
    const anonymous = await http(`${writer}/healthz/shares`);
    const health = await eventually('every share served', async () => {
      const value = await shareHealth(writer);
      return ['threadnote', 'platform', 'archive'].every(
        share => healthOf(value, share).state === 'healthy' || healthOf(value, share).health === 'healthy',
      )
        ? value
        : undefined;
    });
    check(anonymous.status === 401, `/healthz/shares without a token answered ${anonymous.status}`);
    const teams = await composeMust(['exec', '-T', 'writer', 'cat', '/var/lib/threadnote/share/teams.json']);
    check(
      ['"platform"', '"threadnote"', '"archive"'].every(share => teams.includes(share)),
      'teams.json misses a share',
    );
    return `/healthz 200, /readyz 200, /healthz/shares 401 without token, every share healthy: ${JSON.stringify(health).slice(0, 200)}`;
  });

  await scenario(
    'single-tools-list',
    'Request context; Agent guidance (tool descriptions carry the contract)',
    async () => {
      const listed = await mcp('tools/list', {});
      const names = ((listed.result.tools ?? []) as Fields[]).map(entry => String(entry.name)).sort();
      const expected = ['list_context', 'memory_write_status', 'read_context', 'recall_context', 'remember_context'];
      check(JSON.stringify(names) === JSON.stringify(expected), `tools ${names.join(',')}`);
      const missing = missingContractMarkers(listed);
      check(missing.length === 0, `tool descriptions lack the contract markers ${missing.join(', ')}`);
      check(
        listed.body.includes('minSequence') && listed.body.includes('expectedContentHash'),
        'schemas lack minSequence or expectedContentHash',
      );
      return `stateless tools/list through the gateway: ${names.join(', ')}; all ${CONTRACT_MARKERS.length} contract markers and minSequence/expectedContentHash present`;
    },
  );

  await scenario(
    'single-2025-session',
    'Protocol and replicas (the single server accepts 2025 sessions with a cap)',
    async () => {
      const response = await http(`${GATEWAY}/mcp`, {
        body: JSON.stringify({
          id: 1,
          jsonrpc: '2.0',
          method: 'initialize',
          params: {capabilities: {}, clientInfo: {name: 'legacy', version: '1'}, protocolVersion: '2025-06-18'},
        }),
        headers: {accept: 'application/json, text/event-stream', 'content-type': 'application/json'},
        method: 'POST',
      });
      const session = response.headers.get('mcp-session-id');
      check(response.status === 200 && session, `2025 initialize answered ${response.status} without a session`);
      const missing = CONTRACT_MARKERS.filter(marker => !response.body.includes(`[${marker}]`));
      check(missing.length === 0, `the server instructions lack the contract markers ${missing.join(', ')}`);
      return `the single server accepts a 2025 initialize: 200 with mcp-session-id; its instructions have all ${CONTRACT_MARKERS.length} contract markers`;
    },
  );

  await scenario('single-recall-read-list', 'Recall; Consistency (single server)', async () => {
    const recall = await eventually(
      'recall of the seeded memory',
      async () => {
        const value = await tool('recall_context', {project, query: 'release train Thursday'});
        return value.text.includes('release-train') ? value : undefined;
      },
      120_000,
      3000,
    );
    const uri = 'threadnote://user/team-memory/memories/shared/threadnote/durable/projects/threadnote/release-train.md';
    const read = await tool('read_context', {responseFormat: 'dual', uri});
    check(read.text.includes('every Thursday at noon'), `read: ${read.text.slice(0, 200)}`);
    check(typeof read.structured.contentHash === 'string', 'read has no contentHash');
    const list = await tool('list_context', {
      uri: 'threadnote://user/team-memory/memories/shared/platform',
      recursive: true,
    });
    check(list.text.includes('deploy-window'), `list: ${list.text.slice(0, 200)}`);
    return `recall found release-train (${recall.ms} ms); read has the seeded body and contentHash; list shows platform/deploy-window`;
  });

  const requestId = `replica-request-${RUN}`;
  await scenario(
    'single-remember-receipt-push-author',
    'Durable write; Current limits (bot author, unverified client)',
    async () => {
      const write = await tool(
        'remember_context',
        {kind: 'durable', project, share: 'threadnote', text: `The replica smoke ${RUN} wrote this memory.`, topic},
        {requestId},
      );
      receipt = write.structured;
      check(
        typeof receipt.sequence === 'number' && typeof receipt.operationId === 'string',
        `receipt ${JSON.stringify(receipt)}`,
      );
      check(
        receipt.pushState === 'pending' || receipt.pushState === 'pushed',
        `pushState ${String(receipt.pushState)}`,
      );
      await waitPushed(String(receipt.operationId));
      const author = await onGitServer(
        `git -C /srv/git/threadnote-memory.git log -1 --format='%an <%ae>|%cn <%ce>' main -- durable/projects/${project}/${topic}.md`,
      );
      const body = await remoteFile('threadnote', `durable/projects/${project}/${topic}.md`);
      check(author.trim() === `${BOT}|${BOT}`, `author ${author}`);
      check(
        body.includes(`unverified:${USER_AGENT}`),
        'source_agent_client is not the unverified forwarded user agent',
      );
      return `receipt seq ${receipt.sequence} op ${receipt.operationId} ${receipt.pushState} in ${write.ms} ms -> pushed; author and committer ${BOT}; source_agent_client unverified:${USER_AGENT}`;
    },
  );

  await scenario(
    'single-request-log',
    'Observability (one structured request log line per MCP call on stdout)',
    async () => {
      const log = await serverLog('writer');
      const entries = log.events('mcp-request');
      const entry = entries.find(candidate => candidate.requestId === requestId);
      check(entry !== undefined, `no request log line carries the gateway x-request-id (${entries.length} lines)`);
      check(
        entry?.tool === 'remember_context' &&
          entry.method === 'tools/call' &&
          entry.outcome === 'ok' &&
          entry.role === 'all' &&
          entry.sequence === receipt.sequence &&
          typeof entry.durationMs === 'number',
        `request log line ${JSON.stringify(entry)}`,
      );
      check(
        (entry?.caller as Fields | undefined)?.client === `unverified:${USER_AGENT}`,
        `caller ${JSON.stringify(entry?.caller)}`,
      );
      check(!log.text.includes(`The replica smoke ${RUN} wrote this memory.`), 'the server log holds memory content');
      check(bearer === '' || !log.text.includes(bearer), 'the server log holds the bearer token');
      return `${entries.length} request log lines; the write has ${JSON.stringify(entry)}; no memory text or token`;
    },
  );

  await scenario('single-write-routing', 'Write routing', async () => {
    const existing = await tool('remember_context', {
      kind: 'durable',
      project: 'payments',
      text: 'Payments freezes deploys on public holidays.',
      topic: `holidays-${RUN}`,
    });
    const fresh = await tool('remember_context', {
      kind: 'durable',
      project: `new-${RUN}`,
      text: 'A memory of a new project.',
      topic: 'first',
    });
    check(existing.structured.share === 'platform', `existing project went to ${String(existing.structured.share)}`);
    check(
      /platform/u.test(fresh.text) && /threadnote/u.test(fresh.text) && fresh.structured.memoryUri === undefined,
      `new project: ${fresh.text.slice(0, 300)}`,
    );
    return `existing project payments routed to platform; new project rejected with the share list: ${fresh.text.slice(0, 160)}`;
  });

  await scenario('single-retry-no-duplicate', 'Concurrent updates (same content hash: no new commit)', async () => {
    const before = await onGitServer('git -C /srv/git/threadnote-memory.git rev-list --count main');
    check(typeof receipt.sequence === 'number', 'no receipt from the earlier write');
    const again = await tool('remember_context', {
      kind: 'durable',
      project,
      share: 'threadnote',
      text: `The replica smoke ${RUN} wrote this memory.`,
      topic,
    });
    await sleep(4000);
    const after = await onGitServer('git -C /srv/git/threadnote-memory.git rev-list --count main');
    check(
      again.structured.sequence === receipt.sequence,
      `retry sequence ${String(again.structured.sequence)} != ${String(receipt.sequence)}`,
    );
    check(before.trim() === after.trim(), `commits ${before.trim()} -> ${after.trim()}`);
    return `retry returned the original sequence ${String(receipt.sequence)}; remote commit count stayed ${after.trim()}`;
  });

  await scenario('single-concurrent-conflict', 'Concurrent updates (memory-conflict)', async () => {
    const uri = String(receipt.memoryUri);
    const hash = String((await tool('read_context', {responseFormat: 'dual', uri})).structured.contentHash);
    const writes = await Promise.all(
      ['A', 'B'].map(agent =>
        tool('remember_context', {
          expectedContentHash: hash,
          kind: 'durable',
          project,
          replaceUri: uri,
          share: 'threadnote',
          text: `Agent ${agent} rewrote the smoke memory.`,
          topic,
        }),
      ),
    );
    const conflicts = writes.filter(write => write.structured.failureCode === 'memory-conflict');
    const wins = writes.filter(
      write => write.structured.failureCode === undefined && typeof write.structured.sequence === 'number',
    );
    check(
      conflicts.length === 1 && wins.length === 1,
      `outcomes ${writes.map(write => String(write.structured.failureCode ?? write.structured.sequence)).join(',')}`,
    );
    const conflict = conflicts[0]!.structured;
    check(
      typeof conflict.contentHash === 'string' && typeof conflict.sequence === 'number',
      'conflict lacks contentHash or sequence',
    );
    const absent = await tool('remember_context', {
      expectedContentHash: 'absent',
      kind: 'durable',
      project,
      share: 'threadnote',
      text: 'Another create.',
      topic,
    });
    check(
      absent.structured.failureCode === 'memory-conflict',
      `absent on an existing topic: ${absent.text.slice(0, 200)}`,
    );
    receipt = {...receipt, ...wins[0]!.structured};
    return `two parallel updates with one expectedContentHash: one receipt (seq ${String(wins[0]!.structured.sequence)}), one memory-conflict with the current hash and seq ${String(conflict.sequence)}; 'absent' on an existing topic also conflicts`;
  });

  await scenario(
    'single-recall-in-time',
    'Consistency (single server: recall sees a new memory after the batch index update)',
    async () => {
      const begin = Date.now();
      const write = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Zebra crossings are painted every spring by the facilities team.',
        topic: `zebra-${RUN}`,
      });
      const found = await eventually(
        'recall of the new memory',
        async () => {
          const value = await tool('recall_context', {
            minSequence: write.structured.sequence,
            project,
            query: 'zebra crossings painted spring',
          });
          return value.text.includes(`zebra-${RUN}`) ? value : undefined;
        },
        60_000,
        1000,
      );
      return `recall with minSequence found the new memory ${Date.now() - begin} ms after the write (last call ${found.ms} ms)`;
    },
  );

  await scenario(
    'single-change-feed-snapshot',
    'Snapshots; Storage (change feed and snapshot in the object store)',
    async () => {
      const feed = await eventually(
        'a change-feed record',
        async () => {
          const keys = await objectKeys('feed/');
          return keys.length > 0 ? keys : undefined;
        },
        30_000,
      );
      const snapshot = await eventually(
        'a snapshot at or after the smoke write',
        async () => {
          const sequence = await latestSnapshotSequence();
          return sequence >= Number(receipt.sequence) ? sequence : undefined;
        },
        150_000,
        5000,
      );
      const parts = await objectKeys('parts/');
      return `${feed.length} feed records (${feed.at(-1)}), snapshot sequence ${snapshot}, ${parts.length} content-addressed parts`;
    },
  );

  await scenario('single-laptop-publish-notification', 'Freshness (publish notification)', async () => {
    const path = `durable/projects/${project}/laptop-${RUN}.md`;
    await onGitServer(
      `w=$(mktemp -d); git clone -q /srv/git/threadnote-memory.git "$w"; mkdir -p "$w/durable/projects/${project}"; ` +
        `printf 'MEMORY\\nkind: durable\\nstatus: active\\nproject: ${project}\\ntopic: laptop-${RUN}\\nmemory_id: tn_laptop_${RUN}\\n\\nA laptop published the observatory schedule.\\n' > "$w/${path}"; ` +
        `git -C "$w" add -A; git -C "$w" -c user.name=laptop -c user.email=laptop@example.invalid commit -q -m 'laptop publish'; git -C "$w" push -q origin HEAD:main; rm -r "$w"`,
    );
    const notify = await http(`${writer}/notifications/share-published`, {
      body: JSON.stringify({share: 'threadnote'}),
      method: 'POST',
    });
    check(notify.status === 202, `notification answered ${notify.status}`);
    const uri = `threadnote://user/team-memory/memories/shared/threadnote/${path}`;
    const begin = Date.now();
    await eventually(
      'the laptop memory on the server',
      async () => ((await tool('read_context', {uri})).text.includes('observatory schedule') ? true : undefined),
      60_000,
    );
    return `laptop push + POST /notifications/share-published (202): read_context served it after ${Date.now() - begin} ms`;
  });

  await scenario(
    'single-push-transient-and-rebase-conflict',
    'Push failures and crash recovery (network error -> degraded; rebase conflict -> conflict flow)',
    async () => {
      const path = `durable/projects/${project}/${topic}.md`;
      await composeMust(['stop', 'gitserver']);
      const write = await tool('remember_context', {
        kind: 'durable',
        project,
        replaceUri: receipt.memoryUri,
        share: 'threadnote',
        text: `The server version ${RUN} while Git is down.`,
        topic,
      });
      check(typeof write.structured.sequence === 'number', `write while Git is down: ${write.text.slice(0, 200)}`);
      const degraded = await eventually(
        'share degraded',
        async () => {
          const value = healthOf(await shareHealth(writer), 'threadnote');
          return JSON.stringify(value).includes('degraded') ? value : undefined;
        },
        60_000,
        2000,
      );
      const metrics = await metricsOf(writer);
      const degradedGauge = metricValue(metrics, 'threadnote_share_degraded', 'share="threadnote"');
      // A laptop pushes an edit of the same memory file meanwhile.
      await asOperator(
        `w=$(mktemp -d); git clone -q /srv/git/threadnote-memory.git "$w"; ` +
          // Like a laptop edit: the memory identity in the header stays, only the body changes.
          `sed -i 's/rewrote the smoke memory/edited the smoke memory on a laptop/' "$w/${path}"; ` +
          `git -C "$w" -c user.name=laptop -c user.email=laptop@example.invalid commit -qam 'laptop edit'; git -C "$w" push -q origin HEAD:main; rm -r "$w"; chown -R 2000:2000 /srv/git`,
      );
      await composeMust(['start', 'gitserver']);
      const healthy = await eventually(
        'share healthy again',
        async () => {
          const value = healthOf(await shareHealth(writer), 'threadnote');
          return JSON.stringify(value).includes('healthy') ? value : undefined;
        },
        240_000,
        3000,
      );
      const status = await writeStatus(String(write.structured.operationId));
      const after = await metricsOf(writer);
      const conflicts = metricValue(after, 'threadnote_share_rebase_conflicts_total', 'share="threadnote"') ?? 0;
      const listed = await compose(['exec', '-T', 'writer', 'threadnote', 'serve', 'admin', 'conflicts', 'threadnote']);
      check(degradedGauge === 1, `threadnote_share_degraded was ${String(degradedGauge)}`);
      check(status.state === 'conflict', `write status after the rebase: ${JSON.stringify(status)}`);
      check(conflicts >= 1, `rebase conflict counter ${conflicts}`);
      check(listed.code === 0 && listed.out.includes(topic), `admin conflicts: ${listed.out || listed.err}`);
      return `Git down: write accepted (seq ${String(write.structured.sequence)}), share ${JSON.stringify(degraded).slice(0, 80)}, degraded gauge 1; laptop edited the same file; after Git returned: ${JSON.stringify(healthy).slice(0, 60)}, op state ${String(status.state)}, rebase_conflicts_total ${conflicts}, admin conflicts lists it`;
    },
  );

  await scenario('single-push-rebase-clean', 'Push failures (non-fast-forward: fetch, rebase, push)', async () => {
    await onGitServer(
      `w=$(mktemp -d); git clone -q /srv/git/threadnote-memory.git "$w"; mkdir -p "$w/durable/projects/${project}"; ` +
        `printf 'MEMORY\\nkind: durable\\nstatus: active\\nproject: ${project}\\ntopic: other-${RUN}\\n\\nAnother laptop memory.\\n' > "$w/durable/projects/${project}/other-${RUN}.md"; ` +
        `git -C "$w" add -A; git -C "$w" -c user.name=laptop -c user.email=laptop@example.invalid commit -q -m 'laptop other'; git -C "$w" push -q origin HEAD:main; rm -r "$w"`,
    );
    const write = await tool('remember_context', {
      kind: 'durable',
      project,
      share: 'threadnote',
      text: 'The rebase smoke memory.',
      topic: `rebase-${RUN}`,
    });
    await waitPushed(String(write.structured.operationId));
    // Each read fails when its file is missing on the remote.
    await remoteFile('threadnote', `durable/projects/${project}/rebase-${RUN}.md`);
    await remoteFile('threadnote', `durable/projects/${project}/other-${RUN}.md`);
    return 'a laptop push made the server push non-fast-forward; the writer rebased and pushed; both files are on main';
  });

  await scenario(
    'single-push-permanent-stuck-retry',
    'Push failures (permanent error -> stuck; operator retry-share)',
    async () => {
      await asOperator(
        'cp /run/replica/gitkeys/authorized_keys /run/replica/gitkeys/authorized_keys.saved; : > /run/replica/gitkeys/authorized_keys',
      );
      const write = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Written while the App lost access.',
        topic: `stuck-${RUN}`,
      });
      const stuck = await eventually(
        'share stuck',
        async () => {
          const value = healthOf(await shareHealth(writer), 'threadnote');
          return JSON.stringify(value).includes('stuck') ? value : undefined;
        },
        90_000,
        2000,
      );
      const rejected = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Rejected while stuck.',
        topic: `stuck-2-${RUN}`,
      });
      const read = await tool('read_context', {uri: write.structured.memoryUri});
      const stuckGauge = metricValue(await metricsOf(writer), 'threadnote_share_stuck', 'share="threadnote"');
      await asOperator('mv /run/replica/gitkeys/authorized_keys.saved /run/replica/gitkeys/authorized_keys');
      const retry = await compose([
        'exec',
        '-T',
        'writer',
        'threadnote',
        'serve',
        'admin',
        'retry-share',
        'threadnote',
      ]);
      await waitPushed(String(write.structured.operationId), 90_000);
      const health = healthOf(await shareHealth(writer), 'threadnote');
      check(
        rejected.structured.failureCode === 'share-stuck' || rejected.text.includes('share-stuck'),
        `write while stuck: ${rejected.text.slice(0, 200)}`,
      );
      check(read.text.includes('the App lost access'), 'reads stopped while stuck');
      check(stuckGauge === 1, `threadnote_share_stuck ${String(stuckGauge)}`);
      check(retry.code === 0, `retry-share: ${retry.err || retry.out}`);
      check(JSON.stringify(health).includes('healthy'), `health after retry ${JSON.stringify(health)}`);
      return `publickey denied -> ${JSON.stringify(stuck).slice(0, 90)}; new write share-stuck; reads continue; stuck gauge 1; key restored + admin retry-share -> pushed, healthy`;
    },
  );

  await scenario(
    'single-token-file-rotation',
    'Git access (token file read on each Git call, no restart)',
    async () => {
      const fill = (host: string) =>
        compose(['exec', '-T', 'writer', 'git', 'credential', 'fill'], {input: `protocol=https\nhost=${host}\n\n`});
      const first = await fill('github.com');
      const ageBefore = metricValue(await metricsOf(writer), 'threadnote_git_token_file_age_seconds');
      await sleep(3000);
      // Like the kubelet: write the new secret next to the old one and swap it in with one rename.
      await asOperator(
        'printf "rotated-%s" "$(date +%s)" > /run/replica/git-token/.token.new; chown 10001:10001 /run/replica/git-token/.token.new; chmod 0400 /run/replica/git-token/.token.new; mv /run/replica/git-token/.token.new /run/replica/git-token/token',
      );
      const second = await fill('github.com');
      const other = await fill('gitlab.example.com');
      const ageAfter = metricValue(await metricsOf(writer), 'threadnote_git_token_file_age_seconds');
      const password = (text: string) => /password=(.*)/u.exec(text)?.[1];
      check(
        password(first.out) !== undefined &&
          password(second.out)?.startsWith('rotated-') &&
          password(first.out) !== password(second.out),
        'the helper did not return the rotated token',
      );
      check(password(other.out) === undefined, 'the helper answered another host');
      check(
        ageBefore !== undefined && ageAfter !== undefined && ageAfter < ageBefore,
        `token age ${String(ageBefore)} -> ${String(ageAfter)}`,
      );
      return `git credential fill for https://github.com returned the old then the rotated token without a restart; another host got no password; token file age ${ageBefore} s -> ${ageAfter} s`;
    },
  );

  await scenario('single-metrics-alerts-prometheus', 'Observability (metrics, alert rules, privacy)', async () => {
    const anonymous = await http(`${writer}/metrics`);
    const metrics = await metricsOf(writer);
    const rules = await Bun.file(join(here, '..', 'alerts.yaml')).text();
    const names = [...new Set([...rules.matchAll(/\b(threadnote_[a-z0-9_]+)/gu)].map(match => match[1]!))];
    const missing = names.filter(name => !metrics.includes(name) && name !== 'threadnote_reader_follow_failures_total');
    const promtool = await run([
      'docker',
      'run',
      '--rm',
      '--entrypoint',
      'promtool',
      '-v',
      `${join(here, '..', 'alerts.yaml')}:/alerts.yaml:ro`,
      'prom/prometheus:v3.4.1',
      'check',
      'rules',
      '/alerts.yaml',
    ]);
    const loaded = JSON.parse((await http(`${PROMETHEUS}/api/v1/rules`)).body) as {
      data: {groups: {rules: unknown[]}[]};
    };
    const ruleCount = loaded.data.groups.reduce((sum, group) => sum + group.rules.length, 0);
    const up = await eventually(
      'writer target up',
      async () => {
        const targets = JSON.parse((await http(`${PROMETHEUS}/api/v1/targets`)).body) as {
          data: {activeTargets: Fields[]};
        };
        const target = targets.data.activeTargets.find(
          entry => (entry.labels as Fields).job === 'threadnote-team-memory-writer',
        );
        return target?.health === 'up' ? target : undefined;
      },
      60_000,
      2000,
    );
    const leaks = metricLabelLeaks(metrics, [topic, `zebra-${RUN}`, 'release train']);
    check(anonymous.status === 401, `/metrics without a token answered ${anonymous.status}`);
    check(missing.length === 0, `alert metrics missing on /metrics: ${missing.join(',')}`);
    check(promtool.code === 0, `promtool: ${promtool.out}${promtool.err}`);
    check(ruleCount === 8, `Prometheus loaded ${ruleCount} rules`);
    check(leaks.length === 0, `metrics carry ${leaks.join(',')}`);
    return `/metrics 401 without token; ${names.length} alert metric names present (reader follow counter on readers); promtool SUCCESS; Prometheus loaded ${ruleCount} rules and scrapes the writer (${String(up.health)}); no URI, project or memory text in labels`;
  });

  await scenario(
    'single-handoff-scope',
    'Handoffs (recall returns a handoff only for its project and branch)',
    async () => {
      const branch = `feature-${RUN}`;
      const saved = await tool('remember_context', {
        kind: 'handoff',
        project,
        text: `Handoff of branch ${branch}: next step is the kiwi migration.`,
        topic: branch,
      });
      check(
        saved.structured.memoryUri !== undefined || saved.text.includes('handoff'),
        `handoff write: ${saved.text.slice(0, 200)}`,
      );
      const plain = await tool('recall_context', {project, query: 'kiwi migration next step'});
      const scoped = await eventually(
        'scoped handoff recall',
        async () => {
          const value = await tool('recall_context', {
            handoffScope: branch,
            project,
            query: 'kiwi migration next step',
          });
          return value.text.includes('handoff') && value.text.includes(branch) ? value : undefined;
        },
        60_000,
        2000,
      );
      check(!plain.text.includes(branch), 'an unscoped recall returned the handoff');
      receipt = {...receipt, handoffUri: saved.structured.memoryUri};
      return `handoff stored; unscoped recall hides it; recall with handoffScope=${branch} returns it (${scoped.ms} ms)`;
    },
  );

  await scenario(
    'single-pod-crash-unpushed',
    'Push failures and crash recovery (pod crash loses no acknowledged write)',
    async () => {
      await composeMust(['stop', 'gitserver']);
      const write = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Acknowledged just before the crash.',
        topic: `crash-${RUN}`,
      });
      check(typeof write.structured.sequence === 'number', `write: ${write.text.slice(0, 200)}`);
      await composeMust(['kill', '-s', 'SIGKILL', 'writer']);
      await composeMust(['start', 'gitserver']);
      await composeMust(['start', 'writer']);
      writer = await portOf('writer', 8080);
      await waitReady(writer);
      const landed = await eventually(
        'crash write on the remote',
        () => remoteFile('threadnote', `durable/projects/${project}/crash-${RUN}.md`),
        180_000,
        3000,
      );
      return `SIGKILL with the commit unpushed; after restart the writer pushed it (${landed.includes('before the crash') ? 'body matches' : 'body differs'})`;
    },
  );

  await scenario(
    'single-restart-unavailable-then-ok',
    'Upgrades (single server Recreate: tools fail during the restart, then succeed)',
    async () => {
      await composeMust(['stop', 'writer']);
      const during = await tool('recall_context', {project, query: 'release train'});
      await composeMust(['start', 'writer']);
      writer = await portOf('writer', 8080);
      await waitReady(writer);
      const after = await eventually(
        'a recall after the restart',
        async () => {
          const value = await tool('recall_context', {project, query: 'release train'});
          return value.status === 200 && value.text.includes('release-train') ? value : undefined;
        },
        120_000,
        2000,
      );
      check(during.status >= 500, `a call during the restart answered ${during.status}`);
      return `during the restart the gateway answered ${during.status}; after /readyz the recall works (${after.ms} ms)`;
    },
  );

  await scenario(
    'single-volume-loss-recovery',
    'Storage; Push failures and crash recovery (writer volume loss)',
    async () => {
      // An acknowledged write that only the change feed holds: Git is down, so it is not pushed before the loss.
      await composeMust(['stop', 'gitserver']);
      const lost = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Only the change feed holds this write.',
        topic: `feed-only-${RUN}`,
      });
      await eventually(
        'the feed record of the write',
        async () => {
          const keys = await objectKeys('feed/');
          return keys.length > 0 &&
            (await Promise.all(keys.slice(-5).map(key => s3.file(key).text()))).some(text =>
              text.includes(`feed-only-${RUN}`),
            )
            ? true
            : undefined;
        },
        30_000,
      );
      await composeMust(['rm', '-s', '-f', 'writer']);
      await must(['docker', 'volume', 'rm', 'threadnote-team-memory-replica_writer-data']);
      await composeMust(['start', 'gitserver']);
      await composeMust(['up', '-d', '--no-deps', 'writer']);
      writer = await portOf('writer', 8080);
      await waitReady(writer, 300_000);
      // A recreated container has a new address, and the gateway finds it only after its next DNS lookup.
      const handoff = await eventually(
        'a gateway read after the recovery',
        async () => {
          const value = await tool('read_context', {uri: receipt.handoffUri});
          return value.status === 502 ? undefined : value;
        },
        60_000,
        1000,
      );
      const durable = await tool('read_context', {uri: receipt.memoryUri});
      const pushed = await eventually(
        'the feed-only write in Git',
        () => remoteFile('threadnote', `durable/projects/${project}/feed-only-${RUN}.md`),
        240_000,
        3000,
      );
      const pending = await eventually(
        'pendingRestores 0',
        async () => {
          const health = await shareHealth(writer);
          return Number(health.pendingRestores ?? 0) === 0 ? health : undefined;
        },
        120_000,
        3000,
      );
      check(handoff.text.includes('kiwi migration'), `handoff after recovery: ${handoff.text.slice(0, 200)}`);
      check(durable.status === 200 && !durable.text.includes('not found'), 'durable read after recovery failed');
      return `volume deleted; the writer restored from the snapshot and the feed: handoff back, durable memory readable, the feed-only write committed and pushed (${pushed.length} bytes), pendingRestores ${String(pending.pendingRestores ?? 0)}`;
    },
  );

  // The server reads its limits only at its start, so this scenario restarts the writer with a small write rate. The
  // scenarios after it keep that rate: their refused writes take no token.
  const refused = {handoff: `ledger-work-${RUN}`, topic: `refused-${RUN}`};
  // Before the rate limit scenario, which leaves one durable write per minute for each share.
  await scenario('single-proposal', 'Proposals (personal token, merge, branch cleanup)', () =>
    proposals('single', writer, writer),
  );

  await scenario(
    'single-write-rate-limit',
    'Write rate limit (busy, retryAfterMs; handoffs are not limited)',
    async () => {
      await asOperator(
        `sed -i 's|"version": 1,|"version": 1, "limits": {"durableWritesPerMinute": 1, "durableWriteBurst": 1},|' /run/replica/config/config.json`,
      );
      await composeMust(['stop', 'writer']);
      await composeMust(['start', 'writer']);
      writer = await portOf('writer', 8080);
      await waitReady(writer);
      const limited = {
        kind: 'durable',
        project: 'payments',
        share: 'platform',
        text: `The second write in one minute ${RUN}.`,
        topic: `rate-2-${RUN}`,
      };
      const first = await eventually(
        'a durable write after the restart',
        async () => {
          const value = await tool('remember_context', {
            kind: 'durable',
            project: 'payments',
            share: 'platform',
            text: `The first write in one minute ${RUN}.`,
            topic: `rate-1-${RUN}`,
          });
          return typeof value.structured.sequence === 'number' ? value : undefined;
        },
        120_000,
        2000,
      );
      const second = await tool('remember_context', limited);
      const waitMs = Number(second.structured.retryAfterMs);
      check(
        second.structured.failureCode === 'busy' &&
          second.structured.retrySafe === true &&
          waitMs > 0 &&
          waitMs <= 60_000,
        `second write: ${second.text.slice(0, 300)} ${JSON.stringify(second.structured)}`,
      );
      const handoffs = await Promise.all(
        [1, 2, 3].map(index =>
          tool('remember_context', {
            kind: 'handoff',
            project: 'payments',
            text: `Handoff ${index} while the durable rate is used up.`,
            topic: `rate-handoff-${index}-${RUN}`,
          }),
        ),
      );
      check(
        handoffs.every(handoff => typeof handoff.structured.memoryUri === 'string'),
        `handoffs: ${handoffs.map(handoff => handoff.text.slice(0, 120)).join(' | ')}`,
      );
      await sleep(waitMs);
      const third = await tool('remember_context', limited);
      check(typeof third.structured.sequence === 'number', `write after the wait: ${third.text.slice(0, 300)}`);
      const metrics = await metricsOf(writer);
      const counted = metricValue(metrics, 'threadnote_write_rate_limited_total', 'share="platform"');
      check(counted === 1, `threadnote_write_rate_limited_total of platform is ${String(counted)}`);
      check(
        metricValue(metrics, 'threadnote_write_rate_limited_total', 'share="threadnote"') === 0,
        'the rate limit of one share counted for another share',
      );
      return `one write per minute: the first write has seq ${String(first.structured.sequence)}; the second is busy, retrySafe true, retryAfterMs ${waitMs}; three handoffs pass meanwhile; the same write after the wait has seq ${String(third.structured.sequence)}; write_rate_limited_total{share="platform"} 1`;
    },
  );

  await scenario('single-read-only-share', 'Write policy (share-read-only)', async () => {
    const worktree = '/var/lib/threadnote/share/worktrees/archive';
    const state = async () => ({
      clone: await composeMust([
        ...['exec', '-T', 'writer', 'sh', '-ec'],
        `git -C ${worktree} rev-parse HEAD; git -C ${worktree} status --porcelain; ls -R ${worktree}`,
      ]),
      remote: await onGitServer('git -C /srv/git/archive-memory.git for-each-ref'),
    });
    const before = await state();
    const write = {
      kind: 'durable',
      project: 'ledger',
      text: `The archive refuses this text ${RUN}.`,
      topic: refused.topic,
    };
    // The project is in the read-only share, so a write without a share goes there too, and to no other share.
    const writes = [
      await tool('remember_context', {...write, share: 'archive'}, {requestId: `replica-share-policy-${RUN}`}),
      await tool('remember_context', write),
    ];
    for (const value of writes)
      check(
        value.structured.failureCode === 'share-read-only' &&
          value.structured.retrySafe === false &&
          value.structured.share === 'archive' &&
          value.structured.memoryUri === undefined,
        `write to the read-only share: ${value.text.slice(0, 200)} ${JSON.stringify(value.structured)}`,
      );
    const after = await state();
    check(JSON.stringify(after) === JSON.stringify(before), `the share changed: ${JSON.stringify({after, before})}`);
    const recall = await tool('recall_context', {project: 'ledger', query: 'ledger closed accounts retention'});
    const read = await tool('read_context', {
      uri: 'threadnote://user/team-memory/memories/shared/archive/durable/projects/ledger/retention.md',
    });
    const handoff = await tool('remember_context', {
      kind: 'handoff',
      project: 'ledger',
      text: `The ledger work stops here ${RUN}.`,
      topic: refused.handoff,
    });
    const handoffRead = await tool('read_context', {uri: handoff.structured.memoryUri});
    check(recall.text.includes('retention'), `recall: ${recall.text.slice(0, 200)}`);
    check(!recall.text.includes(refused.topic), 'recall has the refused memory');
    check(read.text.includes('seven years'), `read: ${read.text.slice(0, 200)}`);
    check(handoffRead.text.includes('ledger work stops'), `handoff: ${handoff.text.slice(0, 200)}`);
    return 'a durable write with the share and one with only its project: share-read-only, retrySafe false; the clone and the remote did not change; recall, read and a handoff of the project work';
  });

  await scenario('single-read-only-token', 'Write policy (token-read-only); Observability (token label)', async () => {
    const id = (name: string) => `replica-token-${name}-${RUN}`;
    const write = {project, text: `A read-only token wrote this ${RUN}.`, topic: refused.topic};
    const durable = await tool(
      'remember_context',
      {...write, kind: 'durable', share: 'threadnote'},
      {readOnly: true, requestId: id('durable')},
    );
    const handoff = await tool(
      'remember_context',
      {...write, kind: 'handoff'},
      {readOnly: true, requestId: id('handoff')},
    );
    for (const value of [durable, handoff])
      check(
        value.structured.failureCode === 'token-read-only' && value.structured.retrySafe === false,
        `write with the read-only token: ${value.text.slice(0, 200)} ${JSON.stringify(value.structured)}`,
      );
    const recall = await tool(
      'recall_context',
      {project, query: 'release train Thursday'},
      {readOnly: true, requestId: id('recall')},
    );
    const read = await tool(
      'read_context',
      {uri: 'threadnote://user/team-memory/memories/shared/threadnote/durable/projects/threadnote/release-train.md'},
      {readOnly: true, requestId: id('read')},
    );
    check(recall.text.includes('release-train'), `recall: ${recall.text.slice(0, 200)}`);
    check(read.text.includes('every Thursday at noon'), `read: ${read.text.slice(0, 200)}`);
    const entries = (await serverLog('writer')).events('mcp-request');
    const entryOf = (requestId: string) => entries.find(entry => entry.requestId === requestId) ?? {};
    for (const [name, outcome] of [
      ['durable', 'token-read-only'],
      ['handoff', 'token-read-only'],
      ['recall', 'ok'],
      ['read', 'ok'],
    ] as const) {
      const entry = entryOf(id(name));
      check(
        entry.token === 'common-portal' && entry.outcome === outcome,
        `request log of ${name}: ${JSON.stringify(entry)}`,
      );
    }
    const writable = entryOf(`replica-share-policy-${RUN}`);
    check(
      writable.token === 'gateway' && writable.outcome === 'share-read-only',
      `request log of the other token: ${JSON.stringify(writable)}`,
    );
    return 'through the second gateway route: token-read-only for a durable write and a handoff, recall and read work; the request log has the token label common-portal with each outcome, and gateway for the other token';
  });

  await scenario(
    'single-policy-metrics-log',
    'Observability (refusal metrics; privacy of metrics and log)',
    async () => {
      const metrics = await metricsOf(writer);
      const refusals = (share: string, reason: string) =>
        metricValue(metrics, 'threadnote_write_refusals_total{', `share="${share}"`, `reason="${reason}"`);
      const counts = {
        archive: refusals('archive', 'share-read-only'),
        none: refusals('_none', 'token-read-only'),
        threadnote: refusals('threadnote', 'token-read-only'),
      };
      check(
        counts.archive === 2 && counts.none === 1 && counts.threadnote === 1,
        `threadnote_write_refusals_total: ${JSON.stringify(counts)}`,
      );
      const leaks = metricLabelLeaks(metrics, ['ledger', 'payments', RUN]);
      check(leaks.length === 0, `metric labels carry ${leaks.join(', ')}`);
      const log = await serverLog('writer');
      const texts = [
        `The archive refuses this text ${RUN}`,
        `A read-only token wrote this ${RUN}`,
        `write in one minute ${RUN}`,
        `The ledger work stops here ${RUN}`,
        refused.topic,
        refused.handoff,
        bearer,
        readOnlyBearer,
      ].filter(text => log.text.includes(text));
      check(texts.length === 0, `the server log holds ${texts.length} private texts`);
      const uris = log.events('mcp-request').filter(entry => JSON.stringify(entry).includes('threadnote://'));
      check(uris.length === 0, `${uris.length} request log lines hold a URI`);
      const busy = log.events('mcp-request').filter(entry => entry.outcome === 'busy');
      check(busy.length >= 1, 'the request log has no busy outcome');
      return `write_refusals_total: share-read-only of archive 2, token-read-only of threadnote 1 and without a share 1; metric labels hold no URI, project or run text; the log has the outcome busy and no memory text, topic, URI or token`;
    },
  );

  await scenario('single-personal-identity', 'Personal identity (single server)', () =>
    personalIdentity('single', [['writer', writer]]),
  );
};

// ---------------------------------------------------------------------------------------------------------------
// Scaled deployment: one writer, two readers behind the gateway, a third reader later.

const scaled = async () => {
  await upShape('scaled');
  let writer = await portOf('writer', 8080);
  const project = 'threadnote';
  let readerA = await portOf('reader-a', 8080);
  const readerB = await portOf('reader-b', 8080);

  await scenario(
    'scaled-readers-ready',
    'Scaling (scaled deployment); Snapshots (reader starts from the newest snapshot)',
    async () => {
      await waitReady(writer);
      const starting = await http(`${readerA}/readyz`);
      await waitReady(readerA, 300_000);
      await waitReady(readerB, 300_000);
      // S-NEW-READER: the writer publishes a start snapshot before any write, so a new reader has the share clone.
      const snapshot = await eventually(
        'the start snapshot before any write',
        async () => {
          const value = await latestSnapshotSequence();
          return value >= 0 ? value : undefined;
        },
        150_000,
        2000,
      );
      await composeMust(['up', '-d', '--no-deps', 'reader-c']);
      const readerC = await portOf('reader-c', 8080);
      await waitReady(readerC, 300_000);
      const recall = await tool('recall_context', {project, query: 'release train Thursday'}, {url: readerC});
      check(recall.text.includes('release-train'), `reader C recall before any write: ${recall.text.slice(0, 200)}`);
      await composeMust(['rm', '-s', '-f', 'reader-c']);
      return `writer ready; reader /readyz first ${starting.status} (${starting.body.slice(0, 60)}), then both readers 200; start snapshot ${snapshot} before any write, and a new reader recalls the seeded memory from it`;
    },
  );

  await scenario('scaled-2025-refused', 'Protocol and replicas (readers accept only 2026-07-28)', async () => {
    const response = await http(`${GATEWAY}/mcp`, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {capabilities: {}, clientInfo: {name: 'legacy', version: '1'}, protocolVersion: '2025-06-18'},
      }),
      headers: {accept: 'application/json, text/event-stream', 'content-type': 'application/json'},
      method: 'POST',
    });
    const listed = await mcp('tools/list', {});
    check(
      response.status === 400 && response.body.includes('unsupported-protocol-version'),
      `2025 initialize answered ${response.status}`,
    );
    check(((listed.result.tools ?? []) as unknown[]).length === 5, 'stateless tools/list through the readers failed');
    const missing = missingContractMarkers(listed);
    check(missing.length === 0, `tool descriptions of a reader lack the contract markers ${missing.join(', ')}`);
    return `2025 initialize through the gateway -> 400 unsupported-protocol-version; stateless tools/list -> 5 tools`;
  });

  let sequence = 0;
  let uri = '';
  await scenario(
    'scaled-read-your-writes',
    'Consistency (minSequence); Write routing (reader forwards writes)',
    async () => {
      const write = await tool(
        'remember_context',
        {
          kind: 'durable',
          project,
          share: 'threadnote',
          text: `Reader A forwarded the write ${RUN}.`,
          topic: `ryw-${RUN}`,
        },
        {url: readerA},
      );
      sequence = Number(write.structured.sequence);
      uri = String(write.structured.memoryUri);
      check(sequence > 0, `write via reader A: ${write.text.slice(0, 200)}`);
      const read = await tool('read_context', {minSequence: sequence, responseFormat: 'dual', uri}, {url: readerB});
      const meta = ((read.result._meta ?? {}) as Fields)['threadnote.io/team-memory-reader'] as Fields | undefined;
      const recall = await tool(
        'recall_context',
        {minSequence: sequence, project, query: `Reader A forwarded the write ${RUN}`},
        {url: readerB},
      );
      check(read.text.includes(`forwarded the write ${RUN}`), `read via reader B: ${read.text.slice(0, 200)}`);
      check(recall.text.includes(`ryw-${RUN}`), `recall via reader B: ${recall.text.slice(0, 300)}`);
      return `remember via reader A -> seq ${sequence}; read via reader B with minSequence is current (${read.ms} ms, reader meta ${JSON.stringify(meta ?? {})}); recall via B finds it`;
    },
  );

  await scenario(
    'scaled-concurrent-conflict-two-readers',
    'Concurrent updates (stale reader -> memory-conflict, safe)',
    async () => {
      const hash = String(
        (await tool('read_context', {minSequence: sequence, responseFormat: 'dual', uri}, {url: readerA})).structured
          .contentHash,
      );
      const writes = await Promise.all(
        [readerA, readerB].map((url, index) =>
          tool(
            'remember_context',
            {
              expectedContentHash: hash,
              kind: 'durable',
              project,
              replaceUri: uri,
              share: 'threadnote',
              text: `Reader ${index} rewrote ${RUN}.`,
              topic: `ryw-${RUN}`,
            },
            {url},
          ),
        ),
      );
      const conflicts = writes.filter(write => write.structured.failureCode === 'memory-conflict');
      check(
        conflicts.length === 1,
        `outcomes ${writes.map(write => String(write.structured.failureCode ?? write.structured.sequence)).join(',')}`,
      );
      const reread = await tool(
        'read_context',
        {minSequence: conflicts[0]!.structured.sequence, responseFormat: 'dual', uri},
        {url: readerB},
      );
      check(
        reread.structured.contentHash === conflicts[0]!.structured.contentHash,
        'a reread with the conflict sequence does not return the current hash',
      );
      sequence = Math.max(...writes.map(write => Number(write.structured.sequence ?? 0)));
      return `parallel updates through reader A and B with one hash: one receipt, one memory-conflict; a reread with its sequence returns the current hash`;
    },
  );

  await scenario(
    'scaled-new-reader-from-snapshot',
    'Snapshots; Scaling (a new reader downloads the snapshot)',
    async () => {
      const snapshot = await eventually(
        'a snapshot after the writes',
        async () => {
          const value = await latestSnapshotSequence();
          return value >= sequence ? value : undefined;
        },
        150_000,
        5000,
      );
      await composeMust(['up', '-d', '--no-deps', 'reader-c']);
      const readerC = await portOf('reader-c', 8080);
      await waitReady(readerC, 300_000);
      const read = await tool('read_context', {responseFormat: 'dual', uri}, {url: readerC});
      const meta = ((read.result._meta ?? {}) as Fields)['threadnote.io/team-memory-reader'] as Fields | undefined;
      check(Number(meta?.snapshotSequence ?? -1) >= snapshot, `reader C meta ${JSON.stringify(meta)}`);
      check(read.text.includes('rewrote'), 'reader C does not serve the newest body');
      await composeMust(['rm', '-s', '-f', 'reader-c']);
      return `snapshot ${snapshot} in the object store; reader C became ready from it (meta ${JSON.stringify(meta)})`;
    },
  );

  await scenario(
    'scaled-writer-down-reads-and-busy',
    'Upgrades (scaled deployment writer restart); Consistency (staleness notice); Observability (writer down)',
    async () => {
      // Readers A and B can start before the start snapshot: its adoption fills the memories of the share clone.
      for (const url of [readerA, readerB])
        await eventually(
          'the seeded memory in the reader recall',
          async () =>
            (await tool('recall_context', {project, query: 'release train Thursday'}, {url})).text.includes(
              'release-train',
            ),
          150_000,
          5000,
        );
      await composeMust(['stop', 'writer']);
      const read = await tool('read_context', {minSequence: sequence + 1000, uri}, {url: readerA});
      const recall = await tool('recall_context', {project, query: 'release train Thursday'});
      const write = await tool(
        'remember_context',
        {
          kind: 'durable',
          project,
          share: 'threadnote',
          text: 'Written while the writer is down.',
          topic: `down-${RUN}`,
        },
        {url: readerA},
      );
      const alert = await eventually(
        'ThreadnoteTeamMemoryWriterDown pending',
        async () => {
          const alerts = JSON.parse((await http(`${PROMETHEUS}/api/v1/alerts`)).body) as {data: {alerts: Fields[]}};
          return alerts.data.alerts.find(
            entry => (entry.labels as Fields).alertname === 'ThreadnoteTeamMemoryWriterDown',
          );
        },
        90_000,
        3000,
      );
      await composeMust(['start', 'writer']);
      // A restarted container gets a new ephemeral host port.
      writer = await portOf('writer', 8080);
      await waitReady(writer);
      const after = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Written after the writer came back.',
        topic: `back-${RUN}`,
      });
      check(
        read.text.includes('Staleness notice') && read.text.includes('rewrote'),
        `read while down: ${read.text.slice(0, 300)}`,
      );
      check(
        recall.text.includes('release-train'),
        `recall through the gateway while the writer was down: HTTP ${recall.status} ${recall.text.slice(0, 300)}`,
      );
      check(
        write.structured.failureCode === 'busy' && typeof write.structured.retryAfterMs === 'number',
        `write while down: ${write.text.slice(0, 300)}`,
      );
      check(typeof after.structured.sequence === 'number', `write after restart: ${after.text.slice(0, 200)}`);
      return `writer stopped: read with a future minSequence -> reader copy + staleness notice; recall through the gateway works; write -> busy retryAfterMs ${String(write.structured.retryAfterMs)}; alert WriterDown ${String(alert.state)}; after restart writes succeed`;
    },
  );

  await scenario(
    'scaled-writer-hung-answer-lost',
    'Request context (60 s call limit); Write routing (writer-answer-lost)',
    async () => {
      await composeMust(['pause', 'writer']);
      const [direct, viaGateway] = await Promise.all([
        tool(
          'remember_context',
          {kind: 'durable', project, share: 'threadnote', text: 'Hung writer, direct.', topic: `hung-direct-${RUN}`},
          {timeoutMs: 120_000, url: readerA},
        ),
        tool(
          'remember_context',
          {kind: 'durable', project, share: 'threadnote', text: 'Hung writer, gateway.', topic: `hung-gateway-${RUN}`},
          {timeoutMs: 120_000},
        ),
      ]);
      await composeMust(['unpause', 'writer']);
      const lost = (value: Mcp) =>
        value.structured.failureCode === 'writer-answer-lost' || value.text.includes('writer-answer-lost');
      check(lost(direct), `direct reader answer after ${direct.ms} ms: ${direct.status} ${direct.text.slice(0, 200)}`);
      // nginx applies its 60 s to each read, the real gateway to the whole call: the answer must come in under 60 s.
      check(
        viaGateway.status === 200 && lost(viaGateway) && viaGateway.ms < 60_000,
        `through the 60 s gateway limit after ${viaGateway.ms} ms: HTTP ${viaGateway.status} ${viaGateway.text.slice(0, 160)}`,
      );
      return `paused writer: reader answered writer-answer-lost after ${direct.ms} ms; through the gateway HTTP ${viaGateway.status} writer-answer-lost after ${viaGateway.ms} ms (< 60 s limit)`;
    },
  );

  readerA = await portOf('reader-a', 8080);
  await scenario('scaled-reader-metrics', 'Observability (reader freshness metrics)', async () => {
    const metrics = await metricsOf(readerA);
    for (const name of [
      'threadnote_tool_calls_total',
      'threadnote_recall_queued',
      'threadnote_process_resident_memory_bytes',
    ])
      check(metrics.includes(name), `reader lacks ${name}`);
    // The follow-failure counter exists from the start, so an alert on it sees the first failure.
    check(
      metricValue(metrics, 'threadnote_reader_follow_failures_total') !== undefined,
      'reader lacks threadnote_reader_follow_failures_total before any failure',
    );
    const targets = JSON.parse((await http(`${PROMETHEUS}/api/v1/targets`)).body) as {data: {activeTargets: Fields[]}};
    const up = targets.data.activeTargets.filter(
      entry => (entry.labels as Fields).job === 'threadnote-team-memory-readers' && entry.health === 'up',
    );
    check(up.length >= 2, `${up.length} reader targets up in Prometheus`);
    return `reader /metrics has tool, queue, process and follow-failure metrics; ${up.length} reader targets up in Prometheus`;
  });

  await scenario(
    'scaled-write-policy',
    'Write policy (a reader forwards the write, the writer refuses it)',
    async () => {
      const write = {kind: 'durable', text: 'A refused write through a reader.', topic: `refused-${RUN}`};
      const share = await tool('remember_context', {...write, project: 'ledger', share: 'archive'});
      const token = await tool('remember_context', {...write, project, share: 'threadnote'}, {readOnly: true});
      const read = await tool('recall_context', {project, query: 'release train Thursday'}, {readOnly: true});
      check(share.structured.failureCode === 'share-read-only', `read-only share: ${share.text.slice(0, 200)}`);
      check(token.structured.failureCode === 'token-read-only', `read-only token: ${token.text.slice(0, 200)}`);
      check(read.text.includes('release-train'), `recall with the read-only token: ${read.text.slice(0, 200)}`);
      return 'through the gateway and a reader: share-read-only, token-read-only, and a recall with the read-only token';
    },
  );

  await scenario('scaled-personal-identity', 'Personal identity (both roles verify the token)', () =>
    personalIdentity('scaled', [
      ['writer', writer],
      ['reader A', readerA],
    ]),
  );
  await scenario('scaled-proposal', 'Proposals (through a reader, merge, branch cleanup)', () =>
    proposals('scaled', writer, readerA),
  );

  // A purge removes the text of every version. Each version has its own word, and no query has one of them.
  const vault = {project: `vault-${RUN}`, topic: `cellar-${RUN}`, words: [`persimmon-${RUN}`, `quince-${RUN}`]};
  const vaultFile = `durable/projects/${vault.project}/${vault.topic}.md`;
  const vaultWrite = (word: string) => ({
    kind: 'durable',
    project: vault.project,
    share: 'threadnote',
    text: `The cellar door opens with the fruit ${word}.`,
    topic: vault.topic,
  });
  const pods = [
    ['writer', writer],
    ['reader A', readerA],
    ['reader B', readerB],
  ] as const;
  /** Waits until a read and a recall of a memory on every pod have these words, or neither them nor the memory. */
  const onEveryPod = async (
    served: boolean,
    memory: {readonly recall: Fields; readonly topic: string; readonly uri: string; readonly words: readonly string[]},
  ) => {
    for (const [pod, url] of pods)
      await eventually(
        `${pod} ${served ? 'to serve' : 'not to serve'} ${memory.topic}`,
        async () => {
          const read = await tool('read_context', {uri: memory.uri}, {url});
          const recall = await tool('recall_context', memory.recall, {url});
          if (read.status !== 200 || recall.status !== 200) return undefined;
          const found = (value: Mcp) => memory.words.some(word => value.body.includes(word));
          return served
            ? found(read) && recall.body.includes(memory.topic)
            : !found(read) && !found(recall) && !recall.body.includes(memory.topic);
        },
        150_000,
        3000,
      );
  };
  const vaultMemory = {
    recall: {project: vault.project, query: 'which fruit opens the cellar door'},
    topic: vault.topic,
    uri: '',
    words: vault.words,
  };
  let vaultBytes = '';

  await scenario('scaled-durable-purge', 'Purge (durable memory: Git, reads, recall, object store)', async () => {
    const first = await tool('remember_context', vaultWrite(vault.words[0]!));
    vaultMemory.uri = String(first.structured.memoryUri);
    await waitPushed(String(first.structured.operationId));
    const second = await tool('remember_context', {...vaultWrite(vault.words[1]!), replaceUri: vaultMemory.uri});
    await waitPushed(String(second.structured.operationId));
    vaultBytes = await remoteFile('threadnote', vaultFile);
    await onEveryPod(true, vaultMemory);
    await eventually(
      'a snapshot with the memory',
      async () => ((await latestSnapshotSequence()) >= Number(second.structured.sequence) ? true : undefined),
      150_000,
      5000,
    );
    const before = {
      git: await remoteHistoryLines('threadnote', vault.words),
      objects: await objectsWith(vault.words),
      volume: await volumeFilesWith(vault.words),
    };
    check(before.volume.length > 0, 'no file of the writer volume holds the memory before the purge');
    check(before.git >= 2, `the remote history holds ${before.git} lines of the two versions before the purge`);
    for (const prefix of ['feed/', 'parts/'])
      check(
        before.objects.some(key => key.startsWith(`${BUCKET_PREFIX}${prefix}`)),
        `no ${prefix} object holds the memory before the purge`,
      );

    const status = await purge(vaultMemory.uri, `replica smoke ${RUN}`);
    check(
      status.state === 'success' &&
        ['drain', 'delete', 'push', 'clean', 'objects'].every(step => (status.steps as Fields)[step] === 'done'),
      `purge-status: ${JSON.stringify(status)}`,
    );
    check(
      ![vault.project, vault.topic, ...vault.words].some(text => JSON.stringify(status).includes(text)),
      'purge-status names the memory',
    );
    const history = await remoteHistoryLines('threadnote', vault.words);
    const objects = await objectsWith(vault.words);
    check(history === 0, `the remote history still holds ${history} lines of the memory`);
    check(objects.length === 0, `live objects still hold the memory: ${objects.join(', ')}`);
    await onEveryPod(false, vaultMemory);
    const volume = await volumeFilesWith(vault.words);
    check(volume.length === 0, `files of the writer volume still hold the memory: ${volume.join(', ')}`);
    await remoteFile('threadnote', 'durable/projects/threadnote/release-train.md');
    return `two versions in ${before.git} lines of the remote history, ${before.objects.length} objects and ${before.volume.length} files of the writer volume; purge-status success with every step done; then 0 lines in all refs of the remote, 0 live objects, 0 files of the writer volume (a text search, which does not read compressed Git objects), and no read or recall on the writer and both readers; another memory of the share stays`;
  });

  await scenario('scaled-purged-content-refused', 'Purge (content-purged)', async () => {
    const before = await onGitServer('git -C /srv/git/threadnote-memory.git rev-parse main');
    for (const word of vault.words) {
      const again = await tool('remember_context', vaultWrite(word));
      check(
        again.structured.failureCode === 'content-purged' && again.structured.retrySafe === false,
        `write back: ${again.text.slice(0, 200)} ${JSON.stringify(again.structured)}`,
      );
    }
    const after = await onGitServer('git -C /srv/git/threadnote-memory.git rev-parse main');
    check(before === after, 'a refused write reached the remote');
    await onEveryPod(false, vaultMemory);
    return 'a write of the first and of the second version through the gateway: content-purged, retrySafe false; the remote and the reads did not change';
  });

  await scenario(
    'scaled-purged-memory-returned',
    'Purge (tombstone: a clone pushes the purged file again)',
    async () => {
      check(vaultBytes !== '', 'no file from before the purge');
      await onGitServer(
        `w=$(mktemp -d); git clone -q /srv/git/threadnote-memory.git "$w"; mkdir -p "$w/$(dirname '${vaultFile}')"; ` +
          `echo '${Buffer.from(vaultBytes).toString('base64')}' | base64 -d > "$w/${vaultFile}"; ` +
          `git -C "$w" add -A; git -C "$w" -c user.name=laptop -c user.email=laptop@example.invalid commit -q -m 'old file'; git -C "$w" push -q origin HEAD:main; rm -r "$w"`,
      );
      check((await remoteHistoryLines('threadnote', vault.words)) > 0, 'the laptop push did not bring the file back');
      const notify = await http(`${writer}/notifications/share-published`, {
        body: JSON.stringify({share: 'threadnote'}),
        method: 'POST',
      });
      check(notify.status === 202, `notification answered ${notify.status}`);
      const hits = await eventually(
        'the tombstone hit',
        async () => {
          const value = metricValue(
            await metricsOf(writer),
            'threadnote_purge_tombstone_hits_total',
            'share="threadnote"',
          );
          return value === undefined || value === 0 ? undefined : value;
        },
        120_000,
        2000,
      );
      await onEveryPod(false, vaultMemory);
      await eventually(
        'the second purge of the remote',
        async () => ((await remoteHistoryLines('threadnote', vault.words)) === 0 ? true : undefined),
        240_000,
        3000,
      );
      const again = await eventually(
        'the log line of the second purge',
        async () => (await serverLog('writer')).events('purge').find(entry => entry.trigger === 'tombstone'),
        120_000,
        3000,
      );
      check(again.outcome === 'success', `second purge: ${JSON.stringify(again)}`);
      check((await objectsWith(vault.words)).length === 0, 'a live object holds the memory that came back');
      return `a laptop commit brought the purged file back: ${hits} tombstone hit; no pod served it, and the writer purged it from the remote again (trigger tombstone, ${String(again.outcome)})`;
    },
  );

  await scenario('scaled-handoff-purge', 'Purge (handoff: reads, recall, object store)', async () => {
    const topic = `cellar-handoff-${RUN}`;
    const words = [`medlar-${RUN}`];
    const saved = await tool('remember_context', {
      kind: 'handoff',
      project,
      text: `The cellar inventory stops at the ${words[0]} shelf.`,
      topic,
    });
    const memory = {
      recall: {handoffScope: topic, project, query: 'where does the cellar inventory stop'},
      topic,
      uri: String(saved.structured.memoryUri),
      words,
    };
    await onEveryPod(true, memory);
    const before = await eventually(
      'the handoff in the feed and in a snapshot',
      async () => {
        const keys = await objectsWith(words);
        return ['feed/', 'parts/'].every(prefix => keys.some(key => key.startsWith(`${BUCKET_PREFIX}${prefix}`)))
          ? keys
          : undefined;
      },
      150_000,
      5000,
    );
    const remote = () => onGitServer('git -C /srv/git/threadnote-memory.git for-each-ref');
    const refs = await remote();
    const status = await purge(memory.uri, `replica smoke ${RUN}`);
    const steps = (status.steps ?? {}) as Fields;
    check(
      status.state === 'success' &&
        status.kind === 'handoff' &&
        ['delete', 'objects'].every(step => steps[step] === 'done') &&
        ['drain', 'push', 'clean'].every(step => steps[step] === 'not-needed'),
      `purge-status: ${JSON.stringify(status)}`,
    );
    const objects = await objectsWith(words);
    check(objects.length === 0, `live objects still hold the handoff: ${objects.join(', ')}`);
    // The recall has the scope in its arguments only, so its answer names the topic only for a found handoff.
    await onEveryPod(false, memory);
    check((await remote()) === refs, 'the purge of a handoff changed the share remote');
    return `the handoff was in ${before.length} objects and on every pod; purge-status success, Git steps not-needed; then 0 live objects, no read or recall on the writer and both readers, and the share remote did not change`;
  });

  await scenario('scaled-purge-remote-changed', 'Purge (share-not-ready after a changed remote)', async () => {
    const file = 'durable/projects/threadnote/release-train.md';
    const refs = () => onGitServer('git -C /srv/git/threadnote-memory.git for-each-ref');
    const setRemote = (from: string, to: string) =>
      asOperator(`sed -i 's|srv/git/${from}.git|srv/git/${to}.git|' /run/replica/config/config.json`);
    const before = await refs();
    await setRemote('threadnote-memory', 'threadnote-moved');
    try {
      await eventually(
        'the warning about the changed remote',
        async () => (await serverLog('writer')).text.includes('share threadnote: the config names another remote'),
        60_000,
        2000,
      );
      const refused = await compose([
        ...['exec', '-T', 'writer', 'threadnote', 'serve', 'admin', 'purge', `threadnote/${file}`],
        ...['--reason', `replica smoke ${RUN}`, '--yes'],
      ]);
      const answer = `${refused.out}${refused.err}`;
      check(refused.code !== 0 && answer.includes('names another remote'), `purge: ${answer.slice(-400)}`);
      check(!answer.includes('srv/git'), 'the refusal names an address');
    } finally {
      await setRemote('threadnote-moved', 'threadnote-memory');
    }
    check((await refs()) === before, 'the refused purge changed the share remote');
    await remoteFile('threadnote', file);
    return 'the running writer logs a warning after the change of remote in the config, and refuses a purge of the share without an address in the answer; the old remote did not change';
  });

  await scenario('scaled-purge-metrics-log', 'Observability (purge metrics; privacy of metrics and log)', async () => {
    const metrics = await metricsOf(writer);
    const counts = {
      contentPurged: metricValue(
        metrics,
        'threadnote_write_refusals_total{',
        'share="threadnote"',
        'reason="content-purged"',
      ),
      purges: metricValue(metrics, 'threadnote_purges_total{', 'result="success"'),
      shareReadOnly: metricValue(
        metrics,
        'threadnote_write_refusals_total{',
        'share="archive"',
        'reason="share-read-only"',
      ),
      tokenReadOnly: metricValue(
        metrics,
        'threadnote_write_refusals_total{',
        'share="threadnote"',
        'reason="token-read-only"',
      ),
      tombstoneHits: metricValue(metrics, 'threadnote_purge_tombstone_hits_total{', 'share="threadnote"'),
    };
    check(
      Object.values(counts).every(count => Number(count) >= 1),
      `counters: ${JSON.stringify(counts)}`,
    );
    const privateTexts = [...vault.words, `medlar-${RUN}`, vault.topic, vault.project, `cellar-handoff-${RUN}`];
    for (const [pod, url] of pods) {
      const leaks = metricLabelLeaks(await metricsOf(url), ['ledger', 'vault', RUN]);
      check(leaks.length === 0, `metric labels of ${pod} carry ${leaks.join(', ')}`);
    }
    const log = await serverLog('writer', 'reader-a', 'reader-b');
    const held = [...privateTexts, bearer, readOnlyBearer].filter(text => log.text.includes(text));
    check(
      held.length === 0,
      `the logs hold ${held.length} private texts: ${held.filter(text => text.includes(RUN)).join(', ')}`,
    );
    const purges = log.events('purge');
    check(
      purges
        .map(entry => `${String(entry.kind)}/${String(entry.trigger)}/${String(entry.outcome)}`)
        .sort()
        .join(' ') === 'durable/operator/success durable/tombstone/success handoff/operator/success',
      `purge log lines: ${JSON.stringify(purges)}`,
    );
    check(
      purges.every(entry => typeof entry.uriHash === 'string' && !JSON.stringify(entry).includes('threadnote://')),
      'a purge log line holds a URI or has no hash',
    );
    const requests = log.events('mcp-request');
    check(
      requests.some(entry => entry.role === 'all' && entry.outcome === 'content-purged') &&
        requests.some(entry => entry.role === 'reader' && entry.outcome === 'forwarded'),
      'the request log misses content-purged on the writer or forwarded on a reader',
    );
    check(
      requests.every(entry => !JSON.stringify(entry).includes('threadnote://')),
      'a request log line holds a URI',
    );
    return `${JSON.stringify(counts)}; metric labels of the three pods hold no URI, project or run text; three purge log lines with uriHash; no memory text, topic, project or token in the logs of the three pods`;
  });
};

// ---------------------------------------------------------------------------------------------------------------

try {
  mkdirSync(work, {recursive: true});
  if (!skipBuild) await buildImage();
  if (only !== 'scaled') await single();
  if (only !== 'single') await scaled();
} catch (error) {
  await scenario('harness', 'n/a', async () => {
    throw error;
  });
} finally {
  if (!keep) await compose(['down', '-v', '--remove-orphans'], {timeoutMs: 180_000});
  const minutes = Math.round((Date.now() - started) / 6000) / 10;
  writeFileSync(join(work, 'smoke-results.json'), JSON.stringify({minutes, results}, null, 2));
  const count = (status: Result['status']) => results.filter(result => result.status === status).length;
  const failed = count('FAIL');
  console.log(
    `\n${count('PASS')} PASS, ${failed} FAIL, ${count('GAP')} GAP in ${minutes} min; results: ${join(work, 'smoke-results.json')}`,
  );
  process.exitCode = failed === 0 ? 0 : 1;
}
