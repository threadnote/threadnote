import {Array as EffectArray} from 'effect';
import {Console, Effect, FileSystem, Option, Path, Result, Schema, Stdio, Stream} from 'effect';
import {
  CLAUDE_SETTINGS_PATH,
  HOOK_CODE_BRIEF_COMMAND,
  HOOK_AUTO_PRECOMPACT_TOPIC,
  HOOK_PRE_COMPACT_COMMAND,
  HOOK_PREFINISH_COMMAND,
  HOOK_PREFINISH_HOST_TIMEOUT_SECONDS,
  HOOK_CLAUDE_SESSION_START_COMMAND,
  HOOK_SESSION_START_COMMAND,
  HOOK_TEST_RUN_COMMAND,
  THREADNOTE_HOOK_MARKER,
  THREADNOTE_HOOK_MARKER_VALUE,
} from './constants.js';
import {runCursorHooksInstall} from './cursor/hooks.js';
import {runCodexHooksInstall} from './codex/hooks.js';
import {openHookConfigFile} from './hook_config_file.js';
import {turnOffConfiguredGitHooks} from './hook_git.js';
import {runOmpHooksInstall} from './omp_hooks.js';
import {parseAgentClient} from './mcp/index.js';
import {captureConsole} from './effect/console.js';
import {compactMcpUtf8Text, encodedMcpBytes} from './text/utf8.js';
import {SystemInfo} from '@threadnote/platform/system';
import {runHandoff, runRecall} from './memory/index.js';
import {applyScrubber} from './share/index.js';
import {distillTrace} from './trace.js';
import type {AgentClient, HookRunnerOptions, HooksInstallOptions} from './types.js';
import type {JsonObject} from '@threadnote/platform/json';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {checkForThreadnoteUpdate} from './release/check.js';
import {expandPath, getInvocationCwd} from '@threadnote/platform/paths';
import {exists, isJsonObject, parseJsonConfigObject, resolveRepoName} from './utils.js';
import {getThreadnoteVersion} from '@threadnote/workspace/runtime-version';
import {withSetupMutationLock} from './setup/lock.js';
import {readAutoUpdateStatus, triggerAutoUpdateIfEnabled} from './release/auto_update.js';
import {markSessionBaseline} from './context_check/session_baseline.js';
import {markTestRunSessionBoundary} from './test_runs/hook.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

type HookEvent = 'PostToolUse' | 'PostToolUseFailure' | 'PreCompact' | 'PreToolUse' | 'SessionStart' | 'Stop';

interface ManagedHookEntry {
  readonly event: HookEvent;
  readonly command: string;
  readonly description: string;
  readonly matcher?: string;
  /** Host limit in seconds; without it the host default applies. */
  readonly timeout?: number;
}

const MANAGED_HOOKS: readonly ManagedHookEntry[] = [
  {
    event: 'PreToolUse',
    command: HOOK_CODE_BRIEF_COMMAND,
    description: 'Show current code-linked memory before editing a cited file.',
    matcher: 'Edit|Write',
  },
  {
    event: 'PreCompact',
    command: HOOK_PRE_COMPACT_COMMAND,
    description: 'Auto-store a handoff snapshot before context compaction so the next turn can recall it.',
  },
  {
    event: 'SessionStart',
    command: HOOK_CLAUDE_SESSION_START_COMMAND,
    description: 'Pre-load the latest handoff for the current repo into the new session context.',
  },
  {
    event: 'PostToolUse',
    command: HOOK_TEST_RUN_COMMAND,
    description: 'Record a recognized test run and its exit status locally; prints nothing.',
    matcher: 'Bash',
  },
  {
    event: 'PostToolUseFailure',
    command: HOOK_TEST_RUN_COMMAND,
    description: 'Record a failed recognized test run locally; prints nothing.',
    matcher: 'Bash',
  },
  {
    event: 'Stop',
    command: HOOK_PREFINISH_COMMAND,
    description: 'Name unchanged code that the changes of this session can affect, at most once per session.',
    timeout: HOOK_PREFINISH_HOST_TIMEOUT_SECONDS,
  },
];

export {parseAgentClient as parseHookClient};

/** Changes the hook file of one agent. It does not touch the opt-out. */
export function runHooksInstall(config: RuntimeConfig, agent: AgentClient, options: HooksInstallOptions) {
  const operation = Effect.gen(function* () {
    switch (agent) {
      case 'claude':
        return yield* runClaudeHooksInstall(options);
      case 'codex':
        return yield* runCodexHooksInstall(options);
      case 'cursor':
        return yield* runCursorHooksInstall(options);
      case 'omp':
        return yield* runOmpHooksInstall(options);
      case 'copilot':
        return yield* printNoHooksSupported('copilot', options.remove === true);
    }
  });
  const apply = options.apply === true && options.dryRun !== true;
  return !apply || options.setupLockHeld === true
    ? operation
    : withSetupMutationLock(config.agentContextHome, operation);
}

class ClaudeHooksConfigError extends Schema.TaggedError<ClaudeHooksConfigError, {readonly brand: unique symbol}>()(
  'ClaudeHooksConfigError',
  {
    message: Schema.String,
  },
) {}

const runClaudeHooksInstall = Effect.fn('hooks.installClaude')(function* (options: HooksInstallOptions) {
  const fs = yield* FileSystem.FileSystem;
  const settingsPath = yield* expandPath(CLAUDE_SETTINGS_PATH);
  const linked = Option.isSome(yield* fs.readLink(settingsPath).pipe(Effect.option));
  if (linked && options.automatic === true)
    return yield* ClaudeHooksConfigError.make({
      message: `${settingsPath} is a symbolic link. To change its target, run threadnote install-hooks claude --apply.`,
    });
  // A direct command keeps the link and changes its target.
  const path = linked ? yield* fs.realPath(settingsPath) : settingsPath;
  const file = yield* openHookConfigFile('Claude', path, message => ClaudeHooksConfigError.make({message}));
  const parsed = parseJsonConfigObject(file.current ?? '{}');
  if (
    !parsed ||
    (parsed.hooks !== undefined && !isJsonObject(parsed.hooks)) ||
    (isJsonObject(parsed.hooks) &&
      EffectArray.some(EffectRecord.values(parsed.hooks), entries => !EffectArray.isArray(entries)))
  ) {
    return yield* ClaudeHooksConfigError.make({
      message: `Refusing to modify invalid Claude settings at ${path}. Expected JSON with an object of hook event arrays.`,
    });
  }
  const remove = options.remove === true;
  const apply = options.apply === true && options.dryRun !== true;
  const next = remove ? withoutThreadnoteHooks(parsed) : withThreadnoteHooks(parsed);
  if (remove ? JSON.stringify(parsed) === JSON.stringify(next) : threadnoteHooksAreCurrent(parsed)) {
    yield* Console.log(`Claude hooks already ${remove ? 'absent' : 'managed'} in ${path}.`);
    return;
  }

  yield* Console.log(`${apply ? 'Updating' : 'Would update'} ${path}:`);
  for (const entry of MANAGED_HOOKS) {
    yield* Console.log(`  ${remove ? '-' : '+'} ${entry.event}: ${entry.command}`);
  }

  if (!apply) {
    yield* Console.log('\nRe-run with --apply to actually modify the file.');
    return;
  }

  yield* file.replace(`${JSON.stringify(next, undefined, 2)}\n`);
  yield* Console.log(`${remove ? 'Removed' : 'Installed'} threadnote-managed Claude hooks.`);
});

export function withThreadnoteHooks(input: JsonObject): JsonObject {
  const hooks: Record<string, unknown> = ensureMutableObject(input.hooks);
  for (const entry of MANAGED_HOOKS) {
    const list = userGroups(ensureMutableArray(hooks[entry.event]));
    list.push({
      [THREADNOTE_HOOK_MARKER]: THREADNOTE_HOOK_MARKER_VALUE,
      matcher: entry.matcher ?? '',
      hooks: [
        {
          type: 'command',
          command: entry.command,
          ...(entry.timeout === undefined ? {} : {timeout: entry.timeout}),
        },
      ],
    });
    hooks[entry.event] = list;
  }
  return {...input, hooks};
}

/** Claude Code drops the marker when it saves its settings, so a missing marker alone is no reason to write the file. */
export function threadnoteHooksAreCurrent(input: JsonObject): boolean {
  if (!isJsonObject(input.hooks)) return false;
  const hooks = EffectRecord.map(input.hooks, groups =>
    EffectArray.isArray(groups)
      ? EffectArray.map(groups, group =>
          isJsonObject(group) && isManagedThreadnoteEntry(group)
            ? {[THREADNOTE_HOOK_MARKER]: THREADNOTE_HOOK_MARKER_VALUE, ...group}
            : group,
        )
      : groups,
  );
  return JSON.stringify({...input, hooks}) === JSON.stringify(withThreadnoteHooks(input));
}

function withoutThreadnoteHooks(input: JsonObject): JsonObject {
  if (!isJsonObject(input.hooks)) {
    return input;
  }
  const hooks: Record<string, unknown> = {};
  for (const [event, value] of EffectRecord.toEntries(input.hooks)) {
    if (!EffectArray.isArray(value)) {
      hooks[event] = value;
      continue;
    }
    const filtered = userGroups(value);
    if (filtered.length > 0) {
      hooks[event] = filtered;
    }
  }
  if (EffectRecord.keys(hooks).length === 0) {
    const next: Record<string, unknown> = {...input};
    delete next.hooks;
    return next;
  }
  return {...input, hooks};
}

/** Every command that Threadnote writes to the Claude settings, or wrote there in an earlier version. */
const CLAUDE_HOOK_COMMANDS: readonly string[] = [
  ...EffectArray.map(MANAGED_HOOKS, entry => entry.command),
  HOOK_SESSION_START_COMMAND,
  'threadnote test-run-hook',
];

/** The groups without the hooks of Threadnote. A hook that the user added to a managed group stays, without the marker. */
function userGroups(groups: readonly unknown[]): unknown[] {
  return EffectArray.flatMap(groups, group => {
    if (!isManagedThreadnoteEntry(group)) return [group];
    if (!isJsonObject(group) || !EffectArray.isArray(group.hooks)) return [];
    const managed = hasMarker(group) ? isThreadnoteHook : isKnownHook;
    const hooks = EffectArray.filter(group.hooks, hook => !managed(hook));
    if (hooks.length === 0) return [];
    const {[THREADNOTE_HOOK_MARKER]: _, ...others} = group;
    return [{...others, hooks}];
  });
}

/** Only in a marked group is each `threadnote` command a managed one. */
const isThreadnoteHook = (hook: unknown) =>
  isJsonObject(hook) &&
  typeof hook.command === 'string' &&
  (EffectString.startsWith('threadnote ')(hook.command) || isKnownHook(hook));

const isKnownHook = (hook: unknown) =>
  isJsonObject(hook) && EffectArray.some(CLAUDE_HOOK_COMMANDS, command => command === hook.command);

const hasMarker = (group: JsonObject) => group[THREADNOTE_HOOK_MARKER] === THREADNOTE_HOOK_MARKER_VALUE;

/** A group with the marker or a known command. Claude Code can drop the marker, also when the user added a hook. */
function isManagedThreadnoteEntry(value: unknown): boolean {
  if (!isJsonObject(value)) return false;
  return hasMarker(value) || (EffectArray.isArray(value.hooks) && EffectArray.some(value.hooks, isKnownHook));
}

function ensureMutableObject(value: unknown): Record<string, unknown> {
  return isJsonObject(value) ? {...value} : {};
}

function ensureMutableArray(value: unknown): unknown[] {
  return EffectArray.isArray(value) ? [...value] : [];
}

function printNoHooksSupported(agent: AgentClient, remove: boolean) {
  if (remove) {
    return Console.log(`${agent} does not expose a hook surface; nothing to remove.`);
  }
  return Console.log(
    EffectArray.join(
      [
        `${agent} does not expose agent-mode hooks today.`,
        'Threadnote already installs user-level instructions for this agent; that remains the active guidance surface.',
        'Hooks support will be added if the agent gains a hook surface upstream.',
      ],
      '\n',
    ),
  );
}

export const hasManagedClaudeHooks = Effect.fn('hooks.hasManagedClaudeHooks')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* expandPath(CLAUDE_SETTINGS_PATH);
  if (!(yield* exists(path))) {
    return false;
  }
  const raw = yield* fs.readFileString(path);
  const parsed = parseJsonConfigObject(raw);
  if (!parsed || !isJsonObject(parsed.hooks)) {
    return false;
  }
  for (const value of EffectRecord.values(parsed.hooks)) {
    if (!EffectArray.isArray(value)) {
      continue;
    }
    if (EffectArray.some(value, item => isManagedThreadnoteEntry(item))) {
      return true;
    }
  }
  return false;
});

export const hasCurrentClaudeHooks = Effect.fn('hooks.hasCurrentClaudeHooks')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* expandPath(CLAUDE_SETTINGS_PATH);
  if (!(yield* exists(path))) return false;
  const parsed = parseJsonConfigObject(yield* fs.readFileString(path));
  return parsed !== undefined && threadnoteHooksAreCurrent(parsed);
});

export function runPreCompactHook(
  config: RuntimeConfig,
  options: HookRunnerOptions & {
    readonly sourceAgentClient?: 'claude' | 'cursor' | 'omp';
    readonly sessionId?: string;
  } = {},
) {
  // Hooks must never block compaction. Anything that throws here gets swallowed
  // and the process still exits 0 — the worst-case is a missed snapshot.
  return Effect.gen(function* () {
    const project = (yield* resolveRepoName()) ?? 'general';
    const sourceAgentClient = options.sourceAgentClient ?? 'claude';
    // Only Claude passes a compatible transcript; other hosts use state-only snapshots.
    const {sessionId, trace}: TraceContext =
      sourceAgentClient === 'claude' ? yield* captureTraceContext() : {sessionId: options.sessionId};
    yield* runHandoff(config, {
      blockers: '- none recorded',
      dryRun: options.dryRun === true,
      nextStep:
        'Continue from this auto-snapshot. A manual `threadnote handoff` will produce a richer write-up if you have more context.',
      project,
      sessionId,
      sourceAgentClient,
      task: `Auto-snapshot captured at ${
        sourceAgentClient === 'claude'
          ? 'Claude PreCompact'
          : `${sourceAgentClient === 'cursor' ? 'Cursor' : 'OMP'} preCompact`
      } (deterministic safety net before context compaction).`,
      tests: '- not recorded (auto-snapshot)',
      topic: HOOK_AUTO_PRECOMPACT_TOPIC,
      trace,
    });
  }).pipe(
    Effect.catch(error =>
      Console.error(
        `threadnote pre-compact-hook: snapshot skipped (${error instanceof Error ? error.message : String(error)})`,
      ),
    ),
  );
}

/**
 * The Claude-installed SessionStart entry: it reads Claude's stdin payload within the hook read bounds, writes the
 * test-run session boundary and the pre-finish baseline silently, and prints exactly the shared SessionStart output. The
 * baseline runs beside the output, so it adds little time.
 */
export function runClaudeSessionStartHook(config: RuntimeConfig, options: HookRunnerOptions = {}) {
  return Effect.gen(function* () {
    const payload =
      options.dryRun === true ? undefined : yield* readHookPayload().pipe(Effect.orElseSucceed(() => undefined));
    if (payload !== undefined) yield* markTestRunSessionBoundary(config.agentContextHome, payload);
    yield* Effect.all(
      [
        runSessionStartHook(config, options),
        payload === undefined ? Effect.void : markSessionBaseline(config.agentContextHome, payload),
      ],
      {concurrency: 2, discard: true},
    );
  });
}

export function runSessionStartHook(config: RuntimeConfig, options: HookRunnerOptions = {}) {
  // Hooks must never block session start. Failures fall through quietly so the
  // user just gets a normal session without injected context.
  return Effect.gen(function* () {
    const banner = yield* sessionStartUpdateBanner(config);
    const queue = yield* sessionStartRecallQueue(config, options).pipe(
      Effect.catch(error =>
        Console.error(
          `threadnote session-start-hook: recall skipped (${compactMcpUtf8Text(error instanceof Error ? error.message : String(error), SESSION_START_RECALL_WARNING_MAXIMUM_BYTES)})`,
        ).pipe(Effect.as(undefined)),
      ),
    );
    const output = renderSessionStartOutput({banner, queue});
    if (output !== '') yield* Console.log(output);
  });
}

function sessionStartRecallQueue(config: RuntimeConfig, options: HookRunnerOptions) {
  return Effect.gen(function* () {
    const project = yield* resolveRepoName();
    if (!project) return undefined;
    const recalled = yield* captureConsole(
      runRecall(config, {
        dryRun: options.dryRun === true,
        inferScope: true,
        nodeLimit: '5',
        // Keep the intent phrase so recall resolves the branch as separate, non-topical context.
        query: `${project} current branch latest handoff durable feature memory`,
      }),
    );
    return renderSessionStartRecallQueue(project, recalled.output);
  });
}

/** The SessionStart output before its final byte guard: the optional update banner, then the queue. */
export function composeSessionStartOutput(parts: {readonly banner?: string; readonly queue?: string}): string {
  const sections = EffectArray.filter([parts.banner, parts.queue], (part): part is string => part !== undefined);
  return EffectArray.join(sections, '\n');
}

/**
 * The SessionStart output exactly as the hook prints it. The final guard leaves one byte for the console newline, so
 * the printed stdout stays within `SESSION_START_OUTPUT_MAXIMUM_BYTES` even if a composed part outgrows its budget.
 */
export function renderSessionStartOutput(parts: {readonly banner?: string; readonly queue?: string}): string {
  return compactMcpUtf8Text(composeSessionStartOutput(parts), SESSION_START_OUTPUT_MAXIMUM_BYTES - 1);
}

/**
 * The session-start hook is an action queue, not a second recall UI. It keeps ranking diagnostics out of the
 * always-injected surface and makes the required pointer-follow explicit. The full explainable recall remains
 * available through recall_context and the interactive CLI. The queue fits its standing-cost byte budget by
 * construction: it bounds the project name and the one warning, then adds ranked pointers only while they fit.
 */
export function renderSessionStartRecallQueue(project: string, recallOutput: string): string {
  const uris = rankedRecallUris(recallOutput).slice(0, SESSION_START_RECALL_POINTER_LIMIT);
  const warning = firstOperationalRecallWarning(recallOutput);
  const header = `## Threadnote — unread context queue for ${compactMcpUtf8Text(project, SESSION_START_PROJECT_MAXIMUM_BYTES)}`;
  const render = (queue: readonly string[], closing: string) =>
    EffectArray.join([header, ...queue, ...(warning === undefined ? [] : [warning]), closing], '\n');
  const readClosing =
    'Required next action: call `read_context` for a relevant URI above before relying on memory-backed claims; a pointer is not evidence until read.';
  const pointers: string[] = [];
  for (const uri of uris) {
    const candidate = [...pointers, `- [unread] ${uri}`];
    if (encodedMcpBytes(render(candidate, readClosing)) > SESSION_START_RECALL_QUEUE_MAXIMUM_BYTES) break;
    pointers.push(`- [unread] ${uri}`);
  }
  if (pointers.length > 0) return render(pointers, readClosing);
  if (uris.length > 0)
    return render(
      ['Recalled pointers are too long to list here.'],
      'Required next action: call `recall_context`, then `read_context` before relying on memory-backed claims.',
    );
  if (warning !== undefined)
    return render(
      ['No unread context pointers were returned, but recall ran in degraded mode.'],
      'Required next action: continue with repository evidence, follow the warning, and retry recall when healthy; an empty queue is not proof that no memory exists.',
    );
  return render(
    ['No unread context pointers were recalled for this workspace.'],
    'Continue with current repository evidence; there is no recalled memory to treat as context.',
  );
}

/** SessionStart-class output budget: everything a host injects from the hook. */
export const SESSION_START_OUTPUT_MAXIMUM_BYTES = 1_024;
/** Worst-case update banner, including the newline that separates it from the queue. */
const SESSION_START_UPDATE_BANNER_MAXIMUM_BYTES = 128;
/** The queue keeps the rest of the budget, less the console newline. */
export const SESSION_START_RECALL_QUEUE_MAXIMUM_BYTES =
  SESSION_START_OUTPUT_MAXIMUM_BYTES - SESSION_START_UPDATE_BANNER_MAXIMUM_BYTES - 1;
const SESSION_START_RECALL_POINTER_LIMIT = 3;
const SESSION_START_PROJECT_MAXIMUM_BYTES = 64;
const SESSION_START_RECALL_WARNING_MAXIMUM_BYTES = 200;
const SESSION_START_UPDATE_VERSION_MAXIMUM_BYTES = 24;
const SESSION_START_RECALL_WARNING_PREFIXES = [
  'Auto-sync warning:',
  'Local AI recall warning:',
  'Recall index warning:',
  'Recall warning:',
  'Recall error:',
] as const;

/** The notify-mode update banner, with both versions bounded so the banner stays within its reserve. */
export function renderSessionStartUpdateBanner(latestVersion: string, currentVersion: string): string {
  const latest = compactMcpUtf8Text(latestVersion, SESSION_START_UPDATE_VERSION_MAXIMUM_BYTES);
  const current = compactMcpUtf8Text(currentVersion, SESSION_START_UPDATE_VERSION_MAXIMUM_BYTES);
  return `[threadnote] v${latest} available (current v${current}). Run: threadnote update\n`;
}

function firstOperationalRecallWarning(output: string): string | undefined {
  const warning = EffectArray.findFirst(
    EffectArray.map(Effect2.pipe(output, EffectString.split(/\r?\n/)), line =>
      Effect2.pipe(line, EffectString.trim, EffectString.replace(/\s+/g, ' ')),
    ),
    line =>
      EffectArray.some(SESSION_START_RECALL_WARNING_PREFIXES, prefix =>
        Effect2.pipe(line, EffectString.startsWith(prefix)),
      ),
  );
  return warning._tag === 'Some'
    ? compactMcpUtf8Text(warning.value, SESSION_START_RECALL_WARNING_MAXIMUM_BYTES)
    : undefined;
}

/** Final guard for a host that injects everything the hook printed, including a skipped-recall message. */
export function boundSessionStartOutput(output: string): string {
  return compactMcpUtf8Text(output, SESSION_START_OUTPUT_MAXIMUM_BYTES);
}

function rankedRecallUris(output: string): readonly string[] {
  const seen = new Set<string>();
  const uris: string[] = [];
  for (const line of Effect2.pipe(output, EffectString.split(/\r?\n/))) {
    const uri = /^\s*\d+\.\s+.*\s·\s+(threadnote:\/\/\S+)\s*$/.exec(line)?.[1];
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    uris.push(uri);
  }
  return uris;
}

interface TraceContext {
  readonly sessionId?: string;
  readonly trace?: string;
}

/**
 * Reads Claude's PreCompact stdin payload and distills the referenced
 * transcript into a short, scrubbed trace. Entirely best-effort: any failure
 * (no stdin, unreadable transcript, unstable format, secret blocker) yields an
 * empty context so the pre-compact snapshot still writes its state-only
 * handoff. Never throws.
 */
const captureTraceContext = Effect.fn('hooks.captureTraceContext')(() =>
  Effect.gen(function* () {
    const payload = yield* readHookPayload();
    if (!payload) {
      return {} satisfies TraceContext;
    }
    const rawTrace = payload.transcriptPath ? yield* distillTrace(payload.transcriptPath) : undefined;
    return {
      sessionId: payload.sessionId,
      trace: rawTrace ? scrubTrace(rawTrace) : undefined,
    } satisfies TraceContext;
  }),
);

/** Redacts soft leaks; drops the trace on a hard credential blocker. */
function scrubTrace(trace: string): string | undefined {
  const result = applyScrubber(trace, {redact: true});
  return result.blocker ? undefined : result.cleaned;
}

/** The raw hook JSON object from stdin, within the hook read bounds; `undefined` when absent or invalid. */
export const readHookJson = Effect.fn('hooks.readJson')(function* () {
  const system = yield* SystemInfo;
  if (system.stdinIsTTY) {
    return undefined;
  }
  const raw = yield* readStdinWithTimeout(1500, 512 * 1024);
  if (!Effect2.pipe(raw, EffectString.trim)) {
    return undefined;
  }
  const parsedResult = Result.try((): unknown => JSON.parse(raw));
  if (Result.isFailure(parsedResult)) {
    return undefined;
  }
  const parsed = parsedResult.success;
  if (!isJsonObject(parsed)) return undefined;
  // A host can start the hook outside the repository: Cursor uses ~/.cursor.
  const roots = EffectArray.isArray(parsed.workspace_roots) ? parsed.workspace_roots.slice(0, 1) : [];
  for (const directory of EffectArray.dedupe([parsed.cwd, ...roots]))
    if (typeof directory === 'string' && directory !== '' && directory !== (yield* getInvocationCwd()))
      yield* turnOffConfiguredGitHooks(directory);
  return parsed;
});

export const readHookPayload = Effect.fn('hooks.readPayload')(function* () {
  const parsed = yield* readHookJson();
  if (parsed === undefined) {
    return undefined;
  }
  return {
    cwd: typeof parsed.cwd === 'string' ? parsed.cwd : undefined,
    hookEventName: typeof parsed.hook_event_name === 'string' ? parsed.hook_event_name : undefined,
    filePath:
      isJsonObject(parsed.tool_input) && typeof parsed.tool_input.file_path === 'string'
        ? parsed.tool_input.file_path
        : undefined,
    toolName: typeof parsed.tool_name === 'string' ? parsed.tool_name : undefined,
    sessionId:
      typeof parsed.session_id === 'string'
        ? parsed.session_id
        : typeof parsed.conversation_id === 'string'
          ? parsed.conversation_id
          : undefined,
    prompt: typeof parsed.prompt === 'string' ? parsed.prompt : undefined,
    turnId: typeof parsed.turn_id === 'string' ? parsed.turn_id : undefined,
    workspaceRoots:
      EffectArray.isArray(parsed.workspace_roots) &&
      EffectArray.every(parsed.workspace_roots, root => typeof root === 'string')
        ? parsed.workspace_roots
        : undefined,
    transcriptPath: typeof parsed.transcript_path === 'string' ? parsed.transcript_path : undefined,
  };
});

const readStdinWithTimeout = Effect.fn('hooks.readStdin')(function* (timeoutMs: number, maxBytes: number) {
  const stdio = yield* Stdio.Stdio;
  return yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.runFold(
      () => '',
      (output, chunk) => Effect2.pipe(`${output}${chunk}`, EffectString.slice(0, maxBytes)),
    ),
    Effect.timeoutOrElse({duration: timeoutMs, orElse: () => Effect.succeed('')}),
    Effect.orElseSucceed(() => ''),
  );
});

function sessionStartUpdateBanner(config: RuntimeConfig) {
  // Automatic mode delegates all network and install work to the detached,
  // install-scoped coordinator. Notify mode retains the cheap daily banner.
  return Effect.gen(function* () {
    const autoUpdate = yield* readAutoUpdateStatus();
    if (autoUpdate.effectivePolicy === 'automatic') {
      yield* triggerAutoUpdateIfEnabled();
      return undefined;
    }
    const path = yield* Path.Path;
    const result = yield* checkForThreadnoteUpdate({
      cachePath: path.join(config.agentContextHome, '.update-state.json'),
      currentVersion: yield* getThreadnoteVersion(),
    });
    return result?.outdated ? renderSessionStartUpdateBanner(result.latestVersion, result.currentVersion) : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));
}
