import {spawn, type ChildProcess} from 'node:child_process';
import {Writable} from 'node:stream';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';
import {Array as EffectArray} from 'effect';

export interface CodeMemoryLinkProcessCaptureOptions {
  readonly allowFailure?: boolean;
  readonly arguments: readonly string[];
  readonly command: string;
  readonly cwd: string;
  /** The command reads this text from file descriptor 3. It is in no argument, environment or file. */
  readonly descriptor3?: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly label: string;
  readonly maxOutputBytes: number;
  /** Ends the process group, as the time limit does. */
  readonly signal?: AbortSignal;
  readonly terminationGraceMilliseconds?: number;
  readonly timeoutMilliseconds: number;
}

export interface CodeMemoryLinkProcessCaptureResult {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
}

/**
 * Run one reviewed evaluation boundary in its own process group. The group is
 * terminated and observed empty even after the leader exits successfully, so a
 * child cannot outlive the candidate, judge, or matrix invocation.
 */
export async function captureCodeMemoryLinkProcessGroup(
  options: CodeMemoryLinkProcessCaptureOptions,
): Promise<CodeMemoryLinkProcessCaptureResult> {
  if (process.platform === 'win32') {
    throw new Error(`${options.label} process-group isolation requires macOS or Linux.`);
  }
  const child = spawn(options.command, [...options.arguments], {
    cwd: options.cwd,
    detached: true,
    env: {...options.environment},
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe', ...(options.descriptor3 === undefined ? [] : ['pipe' as const])],
  });
  const descriptor3 = child.stdio[3];
  if (descriptor3 instanceof Writable) {
    // The command can end before it reads the text.
    descriptor3.on('error', () => undefined);
    descriptor3.end(options.descriptor3);
  }
  let processError: unknown;
  const close = new Promise<number | null>(resolvePromise => {
    child.once('error', cause => {
      processError = cause;
    });
    child.once('close', code => resolvePromise(code));
  });
  const groupId = child.pid;
  if (groupId === undefined || groupId <= 0) {
    child.kill('SIGKILL');
    throw new Error(`${options.label} process has no valid process-group id.`);
  }
  if (child.stdout === null || child.stderr === null) {
    child.kill('SIGKILL');
    throw new Error(`${options.label} process output pipes were not available.`);
  }
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let outputBytes = 0;
  let outputExceeded = false;
  let timedOut = false;
  let termination: Promise<void> | undefined;
  const terminate = (): Promise<void> =>
    (termination ??= terminateCodeMemoryLinkProcessGroup(child, groupId, {
      graceMilliseconds: options.terminationGraceMilliseconds ?? 1_000,
      label: options.label,
    }));
  // Without this, a group that nobody can end would keep the caller waiting for `close`.
  let failTermination: (cause: unknown) => void = () => undefined;
  const terminationFailure = new Promise<never>((_resolve, reject) => {
    failTermination = reject;
  });
  const beginTermination = (): void => {
    void terminate().catch(failTermination);
  };
  const collect = (destination: Buffer[]) => (value: Uint8Array) => {
    const chunk = Buffer.from(value);
    outputBytes += chunk.byteLength;
    if (outputBytes > options.maxOutputBytes) {
      outputExceeded = true;
      beginTermination();
      return;
    }
    destination.push(chunk);
  };
  child.stdout.on('data', collect(stdout));
  child.stderr.on('data', collect(stderr));
  options.signal?.addEventListener('abort', beginTermination, {once: true});
  const timeout = setTimeout(() => {
    timedOut = true;
    beginTermination();
  }, options.timeoutMilliseconds);
  let exitCode: number | null;
  try {
    exitCode = await Promise.race([close, terminationFailure]);
    if (processError !== undefined) throw new Error(`${options.label} process failed to start.`, {cause: processError});
  } finally {
    clearTimeout(timeout);
    await terminate();
  }
  if (timedOut) throw new Error(`${options.label} exceeded ${options.timeoutMilliseconds} ms.`);
  if (outputExceeded) throw new Error(`${options.label} output exceeded its byte limit.`);
  const result = {
    exitCode: exitCode ?? 255,
    stderr: decodeUtf8(stderr, `${options.label} stderr`),
    stdout: decodeUtf8(stdout, `${options.label} stdout`),
  };
  if (!options.allowFailure && result.exitCode !== 0) {
    throw new Error(`${options.label} failed with exit code ${result.exitCode}.`);
  }
  return result;
}

export async function terminateCodeMemoryLinkProcessGroup(
  child: ChildProcess,
  groupId: number,
  options: {readonly graceMilliseconds: number; readonly label: string},
): Promise<void> {
  signalProcessGroup(groupId, 'SIGTERM');
  if (!(await waitForProcessGroupExit(groupId, options.graceMilliseconds))) {
    signalProcessGroup(groupId, 'SIGKILL');
    if (!(await waitForProcessGroupExit(groupId, 5_000))) {
      throw new Error(`${options.label} process group survived SIGKILL.`);
    }
  }
  if (!(await waitForChildExit(child, 1_000))) {
    throw new Error(`${options.label} process-group leader did not exit.`);
  }
}

export async function codeMemoryLinkProcessGroupMembers(groupId: number): Promise<readonly number[]> {
  if (!Number.isSafeInteger(groupId) || groupId <= 0) throw new Error('Process-group id is invalid.');
  const executable = process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps';
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executable, ['-axo', 'pid=,pgid='], {stdio: ['ignore', 'pipe', 'pipe']});
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    child.stdout.on('data', value => {
      const chunk = Buffer.from(value);
      bytes += chunk.byteLength;
      if (bytes > 8 * 1_024 * 1_024) child.kill('SIGKILL');
      else stdout.push(chunk);
    });
    child.stderr.on('data', value => stderr.push(Buffer.from(value)));
    child.once('error', rejectPromise);
    child.once('exit', code => {
      if (code !== 0 || bytes > 8 * 1_024 * 1_024) {
        rejectPromise(new Error(`Could not inspect process group: ${Buffer.concat(stderr).toString('utf8')}`));
        return;
      }
      resolvePromise(
        EffectArray.flatMap(Effect.pipe(Buffer.concat(stdout).toString('utf8'), EffectString.split(/\r?\n/u)), line => {
          const match = /^\s*([0-9]+)\s+([0-9]+)\s*$/u.exec(line);
          return match?.[2] === String(groupId) ? [Number(match[1])] : [];
        }),
      );
    });
  });
}

/**
 * macOS answers EPERM when the group has only processes that already ended. Each caller then waits until the group is
 * empty, and fails if it is not.
 */
function signalProcessGroup(groupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-groupId, signal);
  } catch (cause) {
    if (!hasCode(cause, 'ESRCH') && !hasCode(cause, 'EPERM')) throw cause;
  }
}

async function waitForProcessGroupExit(groupId: number, timeoutMilliseconds: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMilliseconds;
  do {
    if ((await codeMemoryLinkProcessGroupMembers(groupId)).length === 0) return true;
    await new Promise(resolvePromise => setTimeout(resolvePromise, 10));
  } while (Date.now() < deadline);
  return false;
}

async function waitForChildExit(child: ChildProcess, timeoutMilliseconds: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise(resolvePromise => {
    const timeout = setTimeout(() => resolvePromise(false), timeoutMilliseconds);
    child.once('exit', () => {
      clearTimeout(timeout);
      resolvePromise(true);
    });
  });
}

function decodeUtf8(chunks: readonly Buffer[], label: string): string {
  try {
    return new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks));
  } catch (cause) {
    throw new Error(`${label} was not valid UTF-8.`, {cause});
  }
}

function hasCode(cause: unknown, code: string): boolean {
  return typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === code;
}
