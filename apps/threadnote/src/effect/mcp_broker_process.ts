import {Cause, Effect, Fiber, Logger, Queue, Schema} from 'effect';
import {succeedUndefined} from '@threadnote/platform/optional';
import {activeInstalledRelease} from '../installations.js';
import {
  McpBrokerError,
  runMcpBroker,
  type McpBrokerChild,
  type McpBrokerFailureEvent,
  type McpBrokerUnansweredRequest,
} from '../mcp/broker.js';
import {appendMcpBrokerUnansweredRequests} from './production_log.js';
import {
  makeCodeGraphDiagramResources,
  MCP_DIAGRAM_OWNER_DIRECTORY_ENV,
  readBrokerCodeGraphDiagramResource,
} from '../mcp/code_graph_diagram_resource.js';
import type {StandaloneActiveRelease} from '../process/standalone_lease.js';
import {
  takePreparedAgentSessionEnvironment,
  withAgentSessionEnvironment,
  withoutTelemetrySessionEnvironment,
  type PreparedAgentSession,
} from '../telemetry/session.js';
import {SystemInfo, type SystemInfoShape} from '@threadnote/platform/system';
import {emitAnonymousTelemetryEvent, withAnonymousTelemetry} from './telemetry.js';
import {triggerAutoUpdateIfEnabled} from '../release/auto_update.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {
  sanitizeThreadnoteProcessClientInfo,
  setThreadnoteProcessClientInfo,
  type ThreadnoteProcessClientInfo,
} from '../process/diagnostics.js';

const AUTO_UPDATE_CHECK_INTERVAL_MILLISECONDS = 15 * 60 * 1_000;
const UNANSWERED_REQUEST_DRAIN_TIMEOUT = '3 seconds';

interface ActiveReleaseRequest {
  readonly kind: 'release';
  readonly reject: (cause: unknown) => void;
  readonly resolve: (release: StandaloneActiveRelease | undefined) => void;
}

type BrokerResourceReply = Effect.Success<ReturnType<typeof readBrokerCodeGraphDiagramResource>>;
interface BrokerResourceRequest {
  readonly kind: 'resource';
  readonly params: unknown;
  readonly resolve: (reply: BrokerResourceReply) => void;
}

/** Runtime boundary for the stable MCP broker's stdio and child process. */
const mcpBrokerProgram = Effect.fnUntraced(function* (home: string) {
  const system = yield* SystemInfo;
  const diagrams = yield* makeCodeGraphDiagramResources('broker');
  const agentSession = yield* Effect.sync(() =>
    takePreparedAgentSessionEnvironment(system.environment(), 'mcp-broker-runtime'),
  ).pipe(Effect.catchCause(() => succeedUndefined));
  const brokerFailureEvents = yield* Queue.dropping<McpBrokerFailureEvent>(64);
  const unansweredRequests = yield* Queue.dropping<McpBrokerUnansweredRequest, Cause.Done>(64);
  // Each pass writes every queued report in one append; the loop ends once the
  // queue is ended and drained.
  const unansweredWriter = yield* Effect.forkScoped(
    Effect.forever(
      Queue.takeAll(unansweredRequests).pipe(
        Effect.flatMap(events => appendMcpBrokerUnansweredRequests(home, events).pipe(Effect.ignoreCause)),
      ),
    ).pipe(Effect.ignore),
  );
  const clientInfoEvents = yield* Queue.dropping<ThreadnoteProcessClientInfo>(1);
  yield* Effect.forkScoped(
    Effect.forever(Queue.take(clientInfoEvents).pipe(Effect.flatMap(setThreadnoteProcessClientInfo))),
  );
  yield* Effect.forkScoped(
    Effect.forever(Queue.take(brokerFailureEvents).pipe(Effect.flatMap(emitMcpBrokerFailureEvent), Effect.ignoreCause)),
  );
  yield* triggerAutoUpdateIfEnabled(agentSession).pipe(Effect.ignore);
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.sleep(AUTO_UPDATE_CHECK_INTERVAL_MILLISECONDS).pipe(
        Effect.andThen(triggerAutoUpdateIfEnabled(agentSession)),
        Effect.ignore,
      ),
    ),
  );
  const brokerRequests = yield* Queue.unbounded<ActiveReleaseRequest | BrokerResourceRequest>();
  yield* Effect.forkScoped(
    Effect.forever(
      Queue.take(brokerRequests).pipe(
        Effect.flatMap(request =>
          request.kind === 'resource'
            ? readBrokerCodeGraphDiagramResource(diagrams, request.params).pipe(
                Effect.matchCauseEffect({
                  onFailure: () => Effect.sync(() => request.resolve(undefined)),
                  onSuccess: reply => Effect.sync(() => request.resolve(reply)),
                }),
              )
            : activeInstalledRelease().pipe(
                Effect.matchCauseEffect({
                  onFailure: cause =>
                    Effect.sync(() => request.reject(McpBrokerError.make({message: Cause.pretty(cause)}))),
                  onSuccess: release => Effect.sync(() => request.resolve(release)),
                }),
              ),
        ),
      ),
    ),
  );
  yield* Effect.tryPromise({
    try: () =>
      runMcpBroker({
        onClientInfo: value => {
          const info = sanitizeThreadnoteProcessClientInfo(value);
          if (info) Queue.offerUnsafe(clientInfoEvents, info);
        },
        input: Bun.stdin.stream() as AsyncIterable<Uint8Array>,
        onFailure: event => {
          Queue.offerUnsafe(brokerFailureEvents, event);
        },
        onUnansweredRequest: event => {
          Queue.offerUnsafe(unansweredRequests, event);
        },
        readActiveRelease: () => {
          const {promise, reject, resolve} = Promise.withResolvers<StandaloneActiveRelease | undefined>();
          if (!Queue.offerUnsafe(brokerRequests, {kind: 'release', reject, resolve})) {
            reject(McpBrokerError.make({message: 'Threadnote MCP broker active-release reader is unavailable.'}));
          }
          return promise;
        },
        readPrivateResource: params => {
          const {promise, resolve} = Promise.withResolvers<BrokerResourceReply>();
          if (!Queue.offerUnsafe(brokerRequests, {kind: 'resource', params, resolve})) resolve(undefined);
          return promise;
        },
        spawn: release => spawnMcpRuntime(release, system, agentSession, diagrams.directory),
        writeOutput: writeBrokerOutput,
      }),
    catch: cause =>
      Schema.is(McpBrokerError)(cause)
        ? cause
        : McpBrokerError.make({message: cause instanceof Error ? cause.message : String(cause)}),
  }).pipe(
    // A disconnect reports its pending requests just before the broker exits;
    // end the queue and let the writer finish them before the scope closes.
    Effect.ensuring(
      Queue.end(unansweredRequests).pipe(
        Effect.andThen(Fiber.join(unansweredWriter)),
        Effect.timeout(UNANSWERED_REQUEST_DRAIN_TIMEOUT),
        Effect.ignore,
      ),
    ),
  );
});

export const mcpBrokerEffect = (home: string) =>
  withAnonymousTelemetry({component: 'mcp', operation: 'mcp-broker'}, mcpBrokerProgram(home)).pipe(
    // The broker's stdout is the client's JSON-RPC transport. Keep Effect logs
    // on stderr so future diagnostics can never interleave with protocol output
    // (the broker already drops non-JSON child lines, but its own logs bypass
    // that guard).
    Effect.provideService(Logger.LogToStderr, true),
  );

/** @internal Emits one closed, privacy-safe broker recovery observation. */
export function emitMcpBrokerFailureEvent(event: McpBrokerFailureEvent): Effect.Effect<void> {
  return emitAnonymousTelemetryEvent({
    component: 'mcp',
    errorType: 'McpBrokerError',
    event: 'lifecycle',
    operation: mcpBrokerFailureOperation(event),
    outcome: 'failure',
  });
}

function mcpBrokerFailureOperation(event: McpBrokerFailureEvent): string {
  switch (`${event.area}:${event.reason}`) {
    case 'child:exit':
      return 'mcp-broker.child.exit';
    case 'child:spawn':
      return 'mcp-broker.child.spawn';
    case 'child:write':
      return 'mcp-broker.child.write';
    case 'promotion:protocol':
      return 'mcp-broker.promotion.protocol';
    case 'promotion:timeout':
      return 'mcp-broker.promotion.timeout';
    default:
      return 'mcp-broker.unknown';
  }
}

function spawnMcpRuntime(
  release: StandaloneActiveRelease,
  system: SystemInfoShape,
  agentSession: PreparedAgentSession | undefined,
  diagramDirectory: string,
): McpBrokerChild {
  const separator =
    Effect2.pipe(release.releaseRoot, EffectString.endsWith('/')) ||
    Effect2.pipe(release.releaseRoot, EffectString.endsWith('\\'))
      ? ''
      : '/';
  const executable = `${release.releaseRoot}${separator}${system.platform === 'win32' ? 'threadnote.exe' : 'threadnote'}`;
  const child = Bun.spawn({
    cmd: [executable, 'mcp-server'],
    env: {
      ...(agentSession === undefined
        ? withoutTelemetrySessionEnvironment(system.environment())
        : withAgentSessionEnvironment(system.environment(), agentSession, 'mcp-server')),
      THREADNOTE_MCP_BROKER_CHILD: '1',
      [MCP_DIAGRAM_OWNER_DIRECTORY_ENV]: diagramDirectory,
    },
    stdin: 'pipe',
    stderr: 'inherit',
    stdout: 'pipe',
  });
  return {
    exited: child.exited,
    input: child.stdin,
    kill: signal => child.kill(signal),
    output: child.stdout as ReadableStream<Uint8Array> & AsyncIterable<Uint8Array>,
    processId: child.pid,
  };
}

function writeBrokerOutput(line: string): Promise<void> {
  const {promise, reject, resolve} = Promise.withResolvers<void>();
  process.stdout.write(`${line}\n`, error => (error ? reject(error) : resolve()));
  return promise;
}
