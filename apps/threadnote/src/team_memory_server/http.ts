import {
  Array as EffectArray,
  ByteSize,
  Cause,
  Clock,
  Console,
  Effect,
  FileSystem,
  Option,
  type Scope,
  String as EffectString,
} from 'effect';
import * as HttpIncomingMessage from 'effect/http/HttpIncomingMessage';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerError from 'effect/http/HttpServerError';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import {constantTimeHexEqual} from '@threadnote/platform/hmac';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {SystemInfo} from '@threadnote/platform/system';
import {EffectMcpServerAdapter} from '../effect/ai/mcp.js';
import {
  teamMemoryPersonIdentity,
  teamMemoryRequestIdentity,
  type TeamMemoryConfigSource,
  type TeamMemoryLimits,
  type TeamMemoryNotReady,
  type TeamMemoryReadyWarning,
  type TeamMemoryResolvedBearerToken,
  type TeamMemoryServerConfig,
} from './config.js';
import {
  isTeamMemoryResourceMetadataPath,
  makeTeamMemoryPersonCheck,
  TEAM_MEMORY_RESOURCE_METADATA_PATH,
  teamMemoryChallenge,
  teamMemoryResourceMetadata,
} from './identity.js';
import {
  gitTokenFileAgeSeconds,
  makeTeamMemoryMetrics,
  TEAM_MEMORY_DEFAULT_GIT_TOKEN_FILE,
  TEAM_MEMORY_GIT_TOKEN_FILE_ENV,
  type TeamMemoryMetrics,
  type TeamMemoryRoute,
} from './metrics.js';
import {makeTeamMemoryRecallGate, teamMemoryToolHandlerWrapper, type TeamMemoryRecallGate} from './recall_gate.js';
import {
  CurrentTeamMemoryRequestLogEntry,
  recordTeamMemoryRequestMethod,
  teamMemoryRequestId,
  type TeamMemoryRequestLogEntry,
  writeTeamMemoryRequestLog,
} from './request_log.js';
import {makeTeamMemorySessions, type TeamMemorySessions} from './sessions.js';
import {
  githubSignatureMatches,
  publishNotificationShare,
  sharesOfGitHubPush,
  TEAM_MEMORY_GITHUB_WEBHOOK_PATH,
  TEAM_MEMORY_PUBLISH_NOTIFICATION_MAX_BYTES,
  TEAM_MEMORY_PUBLISH_NOTIFICATION_PATH,
} from './webhook.js';
import type {TeamMemoryWriter} from './write_pipeline.js';

export const TEAM_MEMORY_MCP_PATH = '/mcp';
/** The health of each share. It names shares, so it needs the bearer token, unlike `/healthz`. */
export const TEAM_MEMORY_SHARE_HEALTH_PATH = '/healthz/shares';
const INTERNAL_ORIGIN = 'http://team-memory.internal';
const BEARER_PREFIX = 'bearer ';
const MCP_SESSION_ID_HEADER = 'mcp-session-id';
const MCP_PROTOCOL_VERSION_HEADER = 'mcp-protocol-version';
/** The stateless revision: no session, so no initialize admission and no need to parse the body here. */
const MCP_STATELESS_PROTOCOL_VERSION = '2026-07-28';

/**
 * The scaled-deployment routing of one stateless MCP call on a reader: it serves the call through `local`, or forwards
 * it to the writer. See `makeTeamMemoryReaderRoute`.
 */
export type TeamMemoryMcpRoute = <E, R>(
  request: {
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly body: string;
    /** The identity of the caller: a notice of the route names only what this caller can read. */
    readonly identity: unknown;
  },
  local: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>;

export interface TeamMemoryHttpAppOptions {
  readonly configSource: TeamMemoryConfigSource;
  readonly instructions: string;
  /** Read once at start; see the config source for why a later change needs a restart. */
  readonly limits: TeamMemoryLimits;
  /** Shared with the writer, so its counters appear on `/metrics`. */
  readonly metrics?: TeamMemoryMetrics;
  readonly name: string;
  readonly productionLogHome?: string;
  /** Extra readiness checks for `/readyz`, for example that every configured share is registered. */
  readonly readiness?: Effect.Effect<TeamMemoryNotReady | undefined, unknown>;
  readonly registerTools: (server: EffectMcpServerAdapter) => void;
  /** Bounded warning codes a ready `/readyz` lists, for example that recall serves only lexical results. */
  readonly warnings?: Effect.Effect<ReadonlyArray<TeamMemoryReadyWarning>, never>;
  readonly version: string;
  readonly writer?: Pick<TeamMemoryWriter, 'shareGauges' | 'shareStatuses' | 'stuckShareNotices'>;
  /**
   * The restored durable memories of a lost volume that still wait for their share; `/healthz/shares` reports them,
   * as snapshots wait while any is pending.
   */
  readonly pendingRestores?: () => number;
  /**
   * Signals that a share changed in Git, from a publish notification or a verified webhook; the writer refresh
   * queue coalesces it. Without it, both routes are not found.
   */
  readonly requestRefresh?: (share: string) => Effect.Effect<boolean>;
  /**
   * The reader role: only stateless `v2026_07_28` calls are served (a 2025 handshake or session gets `400`), and each
   * call goes through this route.
   */
  readonly readerRoute?: TeamMemoryMcpRoute;
}

export interface TeamMemoryHttpApp {
  readonly handler: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    HttpServerRequest.HttpServerRequest | Scope.Scope
  >;
  readonly metrics: TeamMemoryMetrics;
  readonly recallGate: TeamMemoryRecallGate;
  readonly sessions: TeamMemorySessions;
}

const json = (body: unknown, status: number, headers?: Readonly<Record<string, string>>) =>
  HttpServerResponse.jsonUnsafe(body, {headers, status});

/**
 * Compares the digest of the presented token with the expected digest. The digests have equal length, so the time
 * does not depend on where the tokens differ. No expected digest refuses every request.
 */
export function bearerTokenMatches(authorization: string | undefined, expectedDigest: string | undefined): boolean {
  if (expectedDigest === undefined || authorization === undefined) return false;
  if (EffectString.toLowerCase(EffectString.slice(0, BEARER_PREFIX.length)(authorization)) !== BEARER_PREFIX)
    return false;
  const presented = EffectString.trim(EffectString.slice(BEARER_PREFIX.length)(authorization));
  return constantTimeHexEqual(sha256HexSync(presented), expectedDigest);
}

/**
 * The token entry whose digest matches the presented bearer token. Every configured digest is compared, so the time
 * does not depend on which entry matches. Two entries that share a secret use the least privilege: the returned
 * entry is a read-only match when any match is read-only. No match, including a missing token file, refuses the request.
 */
export function selectBearerToken(
  authorization: string | undefined,
  tokens: readonly TeamMemoryResolvedBearerToken[],
): {readonly label: string; readonly writes: boolean} | undefined {
  let selected: {readonly label: string; readonly writes: boolean} | undefined;
  for (const token of tokens) {
    if (!bearerTokenMatches(authorization, token.digest)) continue;
    if (selected === undefined || (!token.writes && selected.writes))
      selected = {label: token.label, writes: token.writes};
  }
  return selected;
}

/** The caller of an authorized request: a group token, or a verified person. */
type TeamMemoryCaller = {readonly _tag: 'group'} | {readonly _tag: 'person'; readonly sessionOwner: string};

/** The identity of the caller that `authorize` recorded on the request log entry, from the live config. */
const callerIdentity = (
  config: TeamMemoryServerConfig,
  headers: Readonly<Record<string, string | undefined>>,
  entry: TeamMemoryRequestLogEntry | undefined,
) =>
  entry?.person === undefined
    ? teamMemoryRequestIdentity(config, headers, entry?.matchedToken)
    : teamMemoryPersonIdentity(config, headers, entry.person);

/**
 * The team memory HTTP surface: health routes and the resource metadata without a token; the MCP endpoint behind a
 * group token or a personal token; `/metrics` and the share health behind a group token. A request without a valid
 * token gets `401` before session admission and MCP dispatch.
 */
export const makeTeamMemoryHttpApp = Effect.fnUntraced(function* (options: TeamMemoryHttpAppOptions) {
  const metrics = options.metrics ?? makeTeamMemoryMetrics();
  const recallGate = yield* makeTeamMemoryRecallGate(
    {concurrency: options.limits.recallConcurrency, queue: options.limits.recallQueue},
    metrics.recallRejected,
  );
  const adapter = new EffectMcpServerAdapter(
    options.name,
    options.version,
    options.instructions,
    options.productionLogHome,
    teamMemoryToolHandlerWrapper({
      deadlineSeconds: options.limits.toolDeadlineSeconds,
      metrics,
      recallGate,
      ...(options.writer === undefined ? {} : {stuckShares: options.writer.stuckShareNotices}),
    }),
  );
  options.registerTools(adapter);
  let correlation = 0;
  const nextRequestId = (now: number) => () => {
    correlation += 1;
    return `team-memory-${now}-${correlation}`;
  };
  const mcpHttp = yield* HttpRouter.toHttpEffect(
    adapter.httpLayer({
      allowSessionTermination: true,
      path: TEAM_MEMORY_MCP_PATH,
      resolveRequestContext: request =>
        Effect.gen(function* () {
          const config = yield* options.configSource.current;
          const now = yield* Clock.currentTimeMillis;
          // The handler derives the request ID once, in the request log entry. Only the internal session termination
          // dispatches without an entry. The HTTP layer already resolved the caller onto that entry.
          const entry = yield* CurrentTeamMemoryRequestLogEntry;
          const identity = callerIdentity(config, request.headers, entry);
          if (entry !== undefined) entry.identity = identity;
          return {
            correlationId: entry?.requestId ?? 'internal',
            deadlineEpochMilliseconds: now + options.limits.toolDeadlineSeconds * 1000,
            identity,
            policy: {allowedShares: identity.allowedShares},
          };
        }),
    }),
  );
  const services = yield* Effect.context<FileSystem.FileSystem | SystemInfo>();
  // The writer exports the age of the token file that the credential helper reads, from the same variable and default.
  const gitTokenFile =
    options.writer === undefined
      ? undefined
      : ((yield* SystemInfo).environment()[TEAM_MEMORY_GIT_TOKEN_FILE_ENV] ?? TEAM_MEMORY_DEFAULT_GIT_TOKEN_FILE);
  const dispatch = (request: HttpServerRequest.HttpServerRequest) =>
    mcpHttp.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      Effect.scoped,
      Effect.catchCause(cause =>
        Effect.as(
          Effect.logError('Team memory MCP dispatch failed.', cause),
          json({error: 'internal-error', failureCode: 'internal-error'}, 500),
        ),
      ),
    );
  const terminate = (sessionId: string, protocolVersion: string | undefined) =>
    Effect.asVoid(
      dispatch(
        HttpServerRequest.fromWeb(
          new Request(`${INTERNAL_ORIGIN}${TEAM_MEMORY_MCP_PATH}`, {
            headers: {
              'mcp-session-id': sessionId,
              ...(protocolVersion === undefined ? {} : {'mcp-protocol-version': protocolVersion}),
            },
            method: 'DELETE',
          }),
        ),
      ),
    );
  const sessions = makeTeamMemorySessions(
    {cap: options.limits.sessionCap, idleSeconds: options.limits.sessionIdleSeconds},
    terminate,
    metrics,
  );

  const checkPerson = makeTeamMemoryPersonCheck();
  const forbidden = json({error: 'forbidden'}, 403);
  /**
   * Resolves the caller once and keeps it on the request log entry: first the group tokens, then, when the config has
   * `identity`, a personal token. Later identity resolution reads that entry instead of checking the token again. The
   * answer is the caller, or the response that refuses the request.
   */
  const authorize = (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const entry = yield* CurrentTeamMemoryRequestLogEntry;
      const matched = selectBearerToken(request.headers.authorization, yield* options.configSource.bearerTokens);
      if (matched !== undefined) {
        if (entry !== undefined) entry.matchedToken = matched;
        return {_tag: 'group'} satisfies TeamMemoryCaller;
      }
      const config = yield* options.configSource.current;
      const checked = yield* checkPerson(config, request.headers.authorization);
      if (checked._tag === 'unverified')
        return json({error: 'unauthorized'}, 401, {'www-authenticate': teamMemoryChallenge(config.identity)});
      if (checked._tag === 'no-rule') return forbidden;
      if (entry !== undefined) entry.person = checked.person;
      return {_tag: 'person', sessionOwner: checked.sessionOwner} satisfies TeamMemoryCaller;
    });

  /** The protected resource metadata. Without `identity` in the config, the route does not exist. */
  const resourceMetadata = (request: HttpServerRequest.HttpServerRequest, pathname: string) =>
    Effect.gen(function* () {
      const identity = (yield* options.configSource.current).identity;
      if (identity === undefined || !isTeamMemoryResourceMetadataPath(identity, pathname))
        return json({error: 'not-found'}, 404);
      if (request.method !== 'GET' && request.method !== 'HEAD')
        return json({error: 'method-not-allowed'}, 405, {allow: 'GET, HEAD'});
      return json(teamMemoryResourceMetadata(identity), 200);
    });

  // `/readyz` has no token, so its body carries only a bounded reason code; the detail, with paths and share names,
  // goes to stderr once per change.
  let loggedNotReady: string | undefined;
  const notReady = (failure: TeamMemoryNotReady) =>
    Effect.gen(function* () {
      const line = `${failure.reason}: ${failure.detail}`;
      if (line !== loggedNotReady) {
        loggedNotReady = line;
        yield* Console.error(`Threadnote team memory is not ready (${line}).`);
      }
      return json({reason: failure.reason, status: 'not-ready'}, 503);
    });
  const ready = Effect.gen(function* () {
    const missing = Option.getOrUndefined(
      EffectArray.findFirst(yield* options.configSource.bearerTokens, token => token.digest === undefined),
    );
    if (missing !== undefined)
      return yield* notReady({
        detail: `bearer token ${missing.label} is missing, empty or unreadable`,
        reason: 'token-unavailable',
      });
    const failure = options.readiness ? yield* options.readiness : undefined;
    if (failure !== undefined) return yield* notReady(failure);
    loggedNotReady = undefined;
    const config = yield* options.configSource.current;
    const warnings = yield* options.warnings ?? Effect.succeed([]);
    return json({shares: config.shares.length, status: 'ready', ...(warnings.length > 0 ? {warnings} : {})}, 200);
  }).pipe(Effect.catchCause(cause => notReady({detail: Cause.pretty(cause), reason: 'readiness-check-failed'})));

  const maxBodySize = ByteSize.bytes(options.limits.maxRequestBodyBytes);
  const tooLarge = json({error: 'payload-too-large', failureCode: 'payload-too-large'}, 413);
  const isBodyTooLarge = (error: HttpServerError.HttpServerError) =>
    error.reason._tag === 'RequestParseError' && error.reason.reason === 'BodyTooLarge';

  /**
   * Reads the POST body under the size limit. The request caches the body, so the MCP layer reuses this read. The body
   * is parsed only for a possible 2025 initialize: a request with a session or on the stateless revision is not one.
   */
  const admissionBody = (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      if (request.method !== 'POST') return {body: undefined, tooLarge: false};
      const read = yield* Effect.result(
        Effect.provideService(request.text, HttpIncomingMessage.MaxBodySize, maxBodySize),
      );
      if (read._tag === 'Failure') return {body: undefined, tooLarge: isBodyTooLarge(read.failure)};
      const mayInitialize =
        request.headers[MCP_SESSION_ID_HEADER] === undefined &&
        request.headers[MCP_PROTOCOL_VERSION_HEADER] !== MCP_STATELESS_PROTOCOL_VERSION;
      if (!mayInitialize) return {body: undefined, tooLarge: false};
      const parsed = yield* Effect.option(
        Effect.try({catch: () => undefined, try: (): unknown => JSON.parse(read.success)}),
      );
      const body = Option.getOrUndefined(parsed);
      yield* recordTeamMemoryRequestMethod(body);
      return {body, tooLarge: false};
    });

  const routeOf = (pathname: string): TeamMemoryRoute =>
    pathname === '/healthz' || pathname === '/readyz' || pathname === TEAM_MEMORY_SHARE_HEALTH_PATH
      ? 'health'
      : pathname === '/metrics'
        ? 'metrics'
        : pathname === TEAM_MEMORY_MCP_PATH
          ? 'mcp'
          : pathname === TEAM_MEMORY_PUBLISH_NOTIFICATION_PATH
            ? 'notify'
            : pathname === TEAM_MEMORY_GITHUB_WEBHOOK_PATH
              ? 'webhook'
              : 'other';

  /** The body bytes under a size limit, or `undefined` when the body is larger or cannot be read. */
  const bodyBytes = (request: HttpServerRequest.HttpServerRequest, limit: number) =>
    Effect.provideService(request.arrayBuffer, HttpIncomingMessage.MaxBodySize, ByteSize.bytes(limit)).pipe(
      Effect.map(buffer => new Uint8Array(buffer)),
      Effect.option,
      Effect.map(Option.getOrUndefined),
    );

  /**
   * The publish notification of a laptop, after its push. It needs no token: it carries only a share ID and can only
   * queue a coalesced refresh. Every well-formed notification gets `202`, so the route does not tell which shares
   * the writer serves.
   */
  const publishNotification = (
    request: HttpServerRequest.HttpServerRequest,
    requestRefresh: (share: string) => Effect.Effect<boolean>,
  ) =>
    Effect.gen(function* () {
      if (request.method !== 'POST') return json({error: 'method-not-allowed'}, 405, {allow: 'POST'});
      const body = yield* bodyBytes(request, TEAM_MEMORY_PUBLISH_NOTIFICATION_MAX_BYTES);
      const share = body === undefined ? undefined : publishNotificationShare(new TextDecoder().decode(body));
      if (share === undefined) return json({error: 'bad-request'}, 400);
      yield* requestRefresh(share);
      return json({status: 'accepted'}, 202);
    });

  /**
   * The optional GitHub push webhook. Without a configured secret the route does not exist (`404`). A signature that
   * does not verify gets `401` and signals nothing. A verified `ping` gets `200`; a verified `push` signals the
   * shares of its repository; any other event is accepted and ignored.
   */
  const githubWebhook = (
    request: HttpServerRequest.HttpServerRequest,
    requestRefresh: (share: string) => Effect.Effect<boolean>,
  ) =>
    Effect.gen(function* () {
      const secret =
        options.configSource.githubWebhookSecret === undefined
          ? undefined
          : yield* options.configSource.githubWebhookSecret;
      if (secret === undefined) return json({error: 'not-found'}, 404);
      if (request.method !== 'POST') return json({error: 'method-not-allowed'}, 405, {allow: 'POST'});
      const body = yield* bodyBytes(request, options.limits.maxRequestBodyBytes);
      if (body === undefined) return tooLarge;
      if (!githubSignatureMatches(secret, body, request.headers['x-hub-signature-256']))
        return json({error: 'bad-signature'}, 401);
      const event = request.headers['x-github-event'];
      if (event === 'ping') return json({status: 'ok'}, 200);
      if (event !== 'push') return json({status: 'ignored'}, 202);
      const shares = sharesOfGitHubPush(new TextDecoder().decode(body), (yield* options.configSource.current).shares);
      for (const share of shares) yield* requestRefresh(share);
      return json({shares: shares.length, status: 'accepted'}, 202);
    });

  /**
   * A reader serves only the stateless revision, so it keeps no session that a restart or another replica loses. A
   * 2025 handshake, a session header or a call without the stateless revision header gets `400`.
   */
  const unsupportedProtocol = (request: HttpServerRequest.HttpServerRequest) =>
    request.headers[MCP_SESSION_ID_HEADER] !== undefined ||
    request.headers[MCP_PROTOCOL_VERSION_HEADER] !== MCP_STATELESS_PROTOCOL_VERSION;

  const readerCall = (request: HttpServerRequest.HttpServerRequest, route: TeamMemoryMcpRoute) =>
    Effect.gen(function* () {
      if (unsupportedProtocol(request))
        return json(
          {
            error: {
              code: -32600,
              data: {failureCode: 'unsupported-protocol-version', supportedVersions: [MCP_STATELESS_PROTOCOL_VERSION]},
              message: `This team memory reader serves only the stateless MCP protocol ${MCP_STATELESS_PROTOCOL_VERSION}; it opens no 2025 session.`,
            },
            id: null,
            jsonrpc: '2.0',
          },
          400,
        );
      if (request.method !== 'POST') return json({error: 'method-not-allowed'}, 405, {allow: 'POST'});
      const read = yield* Effect.result(
        Effect.provideService(request.text, HttpIncomingMessage.MaxBodySize, maxBodySize),
      );
      if (read._tag === 'Failure') return isBodyTooLarge(read.failure) ? tooLarge : json({error: 'bad-request'}, 400);
      // A forwarded call does not reach the local MCP dispatch, so the reader records the caller identity here.
      const entry = yield* CurrentTeamMemoryRequestLogEntry;
      const identity = callerIdentity(yield* options.configSource.current, request.headers, entry);
      if (entry !== undefined) entry.identity = identity;
      return yield* route({body: read.success, headers: request.headers, identity}, dispatch(request));
    });

  const respond = (request: HttpServerRequest.HttpServerRequest, pathname: string) =>
    Effect.gen(function* () {
      if (pathname === '/healthz') return json({status: 'ok'}, 200);
      if (pathname === '/readyz') return yield* ready;
      if (pathname === TEAM_MEMORY_PUBLISH_NOTIFICATION_PATH && options.requestRefresh !== undefined)
        return yield* publishNotification(request, options.requestRefresh);
      if (pathname === TEAM_MEMORY_GITHUB_WEBHOOK_PATH && options.requestRefresh !== undefined)
        return yield* githubWebhook(request, options.requestRefresh);
      if (EffectString.startsWith(TEAM_MEMORY_RESOURCE_METADATA_PATH)(pathname))
        return yield* resourceMetadata(request, pathname);
      if (pathname !== '/metrics' && pathname !== TEAM_MEMORY_MCP_PATH && pathname !== TEAM_MEMORY_SHARE_HEALTH_PATH)
        return json({error: 'not-found'}, 404);
      const caller = yield* authorize(request);
      if (HttpServerResponse.isHttpServerResponse(caller)) return caller;
      // Both routes name every configured share, so they are only for the group tokens of the operator.
      if (caller._tag === 'person' && pathname !== TEAM_MEMORY_MCP_PATH) return forbidden;
      if (pathname === TEAM_MEMORY_SHARE_HEALTH_PATH)
        return json(
          {
            shares: options.writer === undefined ? [] : yield* options.writer.shareStatuses,
            ...(options.pendingRestores === undefined ? {} : {pendingRestores: options.pendingRestores()}),
          },
          200,
        );
      if (pathname === '/metrics') {
        const gate = yield* recallGate.snapshot;
        const text = yield* metrics
          .scrape({
            recallQueued: gate.queued,
            recallRunning: gate.running,
            sessions: yield* sessions.count,
            ...(options.writer === undefined ? {} : {shares: yield* options.writer.shareGauges}),
            ...(gitTokenFile === undefined
              ? {}
              : {
                  gitTokenFileAgeSeconds: yield* gitTokenFileAgeSeconds(gitTokenFile).pipe(
                    Effect.provideContext(services),
                  ),
                }),
          })
          .pipe(Effect.provideContext(services));
        return HttpServerResponse.text(text, {contentType: 'text/plain; version=0.0.4; charset=utf-8'});
      }
      if (options.readerRoute !== undefined) return yield* readerCall(request, options.readerRoute);
      const admission = yield* admissionBody(request);
      if (admission.tooLarge) return tooLarge;
      return yield* sessions.handle(
        {
          body: admission.body,
          headers: request.headers,
          method: request.method,
          ...(caller._tag === 'person' ? {owner: caller.sessionOwner} : {}),
        },
        dispatch(request),
      );
    });

  const role = options.readerRoute === undefined ? 'all' : 'reader';
  /**
   * Writes the request log line of one MCP request to stdout from its entry. It does not read the request again: a
   * method or identity that the request did not set is logged as `unknown`.
   */
  const logRequest = (
    request: HttpServerRequest.HttpServerRequest,
    entry: TeamMemoryRequestLogEntry,
    status: number,
    startedAt: number,
  ) =>
    Effect.gen(function* () {
      yield* writeTeamMemoryRequestLog({
        endedAt: yield* Clock.currentTimeMillis,
        entry,
        headers: request.headers,
        role,
        startedAt,
        status,
      });
    }).pipe(Effect.ignore);

  const handler = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = EffectString.split('?')(request.url)[0];
    if (pathname !== TEAM_MEMORY_MCP_PATH) {
      const response = yield* respond(request, pathname);
      yield* metrics.httpRequest(routeOf(pathname), response.status);
      return response;
    }
    const startedAt = yield* Clock.currentTimeMillis;
    const entry: TeamMemoryRequestLogEntry = {
      requestId: teamMemoryRequestId(request.headers['x-request-id'], nextRequestId(startedAt)),
    };
    const response = yield* respond(request, pathname).pipe(
      Effect.provideService(CurrentTeamMemoryRequestLogEntry, entry),
    );
    yield* metrics.httpRequest('mcp', response.status);
    yield* logRequest(request, entry, response.status, startedAt);
    return response;
  });

  return {handler, metrics, recallGate, sessions} satisfies TeamMemoryHttpApp;
});
