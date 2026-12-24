import * as Array from 'effect/Array';
import * as Option from 'effect/Option';
import * as Record from 'effect/Record';
import * as Schema from 'effect/Schema';
import * as EffectString from 'effect/String';
import type {NativeWatchState} from '@threadnote/workflow-automations/watch';

const integer = Schema.Int.check(Schema.isBetween({minimum: 0, maximum: Number.MAX_SAFE_INTEGER}));
const portable = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u));
const uuid = Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu));
/** Explicit host configuration comes only from an authorized start/consumer request. */
const absolute = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(/^(?:\/|[A-Za-z]:[\\/])/u),
  Schema.makeFilter(value =>
    Array.some([...value], character =>
      Option.exists(EffectString.codePointAt(character, 0), code => code < 32 || (code >= 127 && code <= 159)),
    )
      ? 'Path contains control characters.'
      : undefined,
  ),
);
const codexExecutable = absolute.check(Schema.isPattern(/[\\/]codex(?:\.exe)?$/iu));
const codexWakeupFields = {
  host: Schema.Literal('codex'),
  executable: codexExecutable,
  threadId: uuid,
};
export const nativeWatchCodexWakeupRequestSchema = Schema.Struct({
  ...codexWakeupFields,
  executable: Schema.optionalKey(codexExecutable),
});
/** A session host wakes by resuming one exclusive registered session for a headless turn. */
const sessionHosts = ['cursor-cli', 'claude-code'] as const;
const sessionHostExecutables: {readonly [Host in (typeof sessionHosts)[number]]: RegExp} = {
  'cursor-cli': /[\\/](?:agent|cursor-agent)(?:\.exe)?$/iu,
  'claude-code': /[\\/]claude(?:\.exe)?$/iu,
};
export const nativeWatchSessionWakeupSchema = Schema.Struct({
  host: Schema.Literals(sessionHosts),
  executable: absolute,
  sessionId: uuid,
  workspace: absolute,
  exclusiveSession: Schema.Literal(true),
}).check(
  Schema.makeFilter(value =>
    sessionHostExecutables[value.host].test(value.executable)
      ? undefined
      : 'The executable is not the registered session host launcher.',
  ),
);
/** A start request can omit the fields the runtime derives; the resolved registration is decoded strictly. */
const sessionWakeupRequestSchema = Schema.Struct({
  host: Schema.Literals(sessionHosts),
  executable: Schema.optionalKey(absolute),
  sessionId: Schema.optionalKey(uuid),
  workspace: Schema.optionalKey(absolute),
  exclusiveSession: Schema.optionalKey(Schema.Literal(true)),
});
export const nativeWatchWakeupHosts = ['codex', ...sessionHosts] as const;
export const nativeWatchWakeupRequestSchema = Schema.Union([
  nativeWatchCodexWakeupRequestSchema,
  sessionWakeupRequestSchema,
]);
export type NativeWatchSessionWakeupRequest = typeof sessionWakeupRequestSchema.Type;
export const nativeWatchWakeupSchema = Schema.Union([Schema.Struct(codexWakeupFields), nativeWatchSessionWakeupSchema]);
export type NativeWatchWakeup = typeof nativeWatchWakeupSchema.Type;
export type NativeWatchSessionWakeup = typeof nativeWatchSessionWakeupSchema.Type;
/** Codex queues into its live thread; every other host is a session host. */
export const isNativeWatchSessionWakeup = <Wakeup extends {readonly host: string}>(
  wakeup: Wakeup | undefined,
): wakeup is Exclude<Wakeup, {readonly host: 'codex'}> => wakeup !== undefined && wakeup.host !== 'codex';
/** A resumed or renewed watch keeps its registered host; each field the request names must equal that registration. */
export const nativeWatchWakeupMatches = (
  requested: typeof nativeWatchWakeupRequestSchema.Type,
  registered: NativeWatchWakeup,
) =>
  Array.every(
    Record.toEntries<string, unknown>(requested),
    ([key, value]) => value === (registered as {readonly [key: string]: unknown})[key],
  );
export const nativeWatchNotificationSchema = Schema.Struct({
  consumerId: portable,
  wakeupId: portable,
  target: nativeWatchWakeupSchema,
  notifiedThrough: integer,
  lastConsumerAt: integer,
  recoveryRequested: Schema.optionalKey(Schema.Boolean),
  outbox: Schema.NullOr(
    Schema.Struct({
      key: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}:[0-9]+:[0-9]+$/u)),
      first: integer,
      last: integer,
      createdAt: integer,
      attempts: Schema.Int.check(Schema.isBetween({minimum: 0, maximum: 3})),
      nextAttemptAt: integer,
      attemptId: Schema.optionalKey(uuid),
      collectorToken: Schema.optionalKey(uuid),
      status: Schema.Literals(['pending', 'sending', 'queued', 'completed', 'failed']),
      receipt: Schema.optionalKey(uuid),
      // New Codex attempts start at zero; positive values claim the arriving notice's durable backlog.
      consumedThrough: Schema.optionalKey(integer),
      error: Schema.optionalKey(
        Schema.Literals([
          'host-command-failed',
          'host-receipt-invalid',
          'host-session-interrupted',
          'host-delivery-ambiguous',
          'host-session-owned',
          'host-permission-denied',
        ]),
      ),
    }),
  ),
  lastReceipt: Schema.optionalKey(
    Schema.Struct({
      key: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}:[0-9]+:[0-9]+$/u)),
      receipt: uuid,
      attemptId: uuid,
      kind: Schema.Literals(['queued-message', 'cli-session-completed']),
      at: integer,
    }),
  ),
});
export type NativeWatchNotification = typeof nativeWatchNotificationSchema.Type;

export function ownedQueuedNativeWatchReceipt(
  value: NativeWatchNotification,
  state: NativeWatchState,
  owner: {consumerId: string; wakeupId?: string},
) {
  const pending = value.outbox;
  if (
    value.target.host === 'codex' &&
    value.consumerId === owner.consumerId &&
    value.wakeupId === owner.wakeupId &&
    state.consumer?.id === owner.consumerId &&
    state.consumer.wakeupId === owner.wakeupId &&
    pending?.status === 'queued' &&
    pending.receipt !== undefined &&
    pending.attemptId !== undefined &&
    pending.attempts > 0
  )
    return pending;
  return undefined;
}

/** Terminal arrival has no lease, delivery, disposition or collector authority. */
export function matchesTerminalNativeWatchArrival(
  value: NativeWatchNotification,
  state: NativeWatchState,
  route: {consumerId: string; wakeupId: string; eventKey: string; attemptId?: string},
): boolean {
  const pending = ownedQueuedNativeWatchReceipt(value, state, route);
  return (
    state.prState !== 'open' &&
    state.events.length === 0 &&
    state.delivery === null &&
    state.acknowledged === state.nextSequence - 1 &&
    !Array.some(state.work, item => item.status === 'open' || item.status === 'blocked') &&
    pending !== undefined &&
    route.attemptId !== undefined &&
    pending.attemptId === route.attemptId &&
    pending.key === route.eventKey &&
    (pending.consumedThrough === 0 || pending.consumedThrough === state.nextSequence - 1)
  );
}

export function validateNativeWatchNotification(value: NativeWatchNotification, state: NativeWatchState): void {
  const consumer = state.consumer;
  if (
    !consumer ||
    consumer.id !== value.consumerId ||
    consumer.wakeupId !== value.wakeupId ||
    value.notifiedThrough >= state.nextSequence
  )
    throw new Error('Notification owner or watermark mismatch.');
  if (value.lastReceipt) {
    const [watchId, first, last] = EffectString.split(value.lastReceipt.key, ':');
    if (
      watchId !== state.watchId ||
      !Number.isSafeInteger(Number(first)) ||
      Number(first) < 1 ||
      Number(first) > Number(last) ||
      Number(last) >= state.nextSequence ||
      isNativeWatchSessionWakeup(value.target) !== (value.lastReceipt.kind === 'cli-session-completed') ||
      (isNativeWatchSessionWakeup(value.target) && value.lastReceipt.receipt !== value.target.sessionId)
    )
      throw new Error('Notification receipt mismatch.');
  }
  const pending = value.outbox;
  if (
    pending &&
    (pending.first !== value.notifiedThrough + 1 ||
      pending.last < pending.first ||
      pending.last >= state.nextSequence ||
      pending.key !== `${state.watchId}:${pending.first}:${pending.last}` ||
      (pending.status === 'queued' || pending.status === 'completed') !== (pending.receipt !== undefined) ||
      ((pending.status === 'sending' || pending.status === 'queued' || pending.status === 'completed') &&
        (!pending.attemptId || !pending.collectorToken)) ||
      (pending.status === 'failed' && pending.attempts < 1) ||
      (pending.status === 'queued' && value.target.host !== 'codex') ||
      (pending.consumedThrough !== undefined &&
        (value.target.host !== 'codex' ||
          (pending.consumedThrough !== 0 &&
            (pending.attempts < 1 ||
              pending.status === 'pending' ||
              pending.consumedThrough < pending.last ||
              pending.consumedThrough >= state.nextSequence)))) ||
      (pending.status === 'completed' &&
        (!isNativeWatchSessionWakeup(value.target) || pending.receipt !== value.target.sessionId)))
  )
    throw new Error('Notification outbox mismatch.');
}

/** A matching arriving notice claims its current backlog; it never disposes or acknowledges work. */
export function consumeNativeWatchNotification(
  value: NativeWatchNotification,
  state: NativeWatchState,
  route: {consumerId: string; wakeupId: string; eventKey: string; attemptId?: string},
): NativeWatchNotification {
  const pending = value.outbox;
  if (
    value.target.host !== 'codex' ||
    value.consumerId !== route.consumerId ||
    value.wakeupId !== route.wakeupId ||
    state.consumer?.id !== route.consumerId ||
    state.consumer.wakeupId !== route.wakeupId ||
    !pending ||
    pending.key !== route.eventKey ||
    pending.attempts < 1 ||
    pending.status === 'pending' ||
    (pending.consumedThrough !== undefined && pending.consumedThrough !== 0) ||
    (route.attemptId !== pending.attemptId && !(pending.consumedThrough === undefined && route.attemptId === undefined))
  )
    return value;
  return {...value, outbox: {...pending, consumedThrough: state.nextSequence - 1}};
}

/** Only newly appended durable sequences create work. A new range starts after ACK, so it carries unacknowledged backlog. */
export function stageNativeWatchNotification(
  value: NativeWatchNotification,
  state: NativeWatchState,
  now: number,
): NativeWatchNotification {
  let notification = value;
  const pending = value.outbox;
  if (pending) {
    // Only a never-invoked range can be suppressed or rebased onto ACK. Invoked ambiguity and host receipts stay retained.
    if (pending.status !== 'pending' || pending.attempts !== 0 || pending.first === state.acknowledged + 1)
      return value;
    notification = {...value, notifiedThrough: Math.max(value.notifiedThrough, state.acknowledged), outbox: null};
    if (state.acknowledged < pending.last) {
      const first = state.acknowledged + 1;
      return {
        ...notification,
        notifiedThrough: state.acknowledged,
        outbox: {...pending, first, key: `${state.watchId}:${first}:${pending.last}`},
      };
    }
  } else if (state.acknowledged > value.notifiedThrough) notification = {...value, notifiedThrough: state.acknowledged};
  if (notification.notifiedThrough === state.nextSequence - 1) return notification;
  const first = state.acknowledged + 1;
  const last = state.nextSequence - 1;
  return {
    ...notification,
    notifiedThrough: state.acknowledged,
    outbox: {
      key: `${state.watchId}:${first}:${last}`,
      first,
      last,
      createdAt: now,
      attempts: 0,
      nextAttemptAt: now,
      status: 'pending',
      ...(value.target.host === 'codex' ? {consumedThrough: 0} : {}),
    },
  };
}

export function nativeWatchNotice(
  route: {
    home: string;
    watchId: string;
    consumerId: string;
    wakeupId: string;
    semantic?: {
      runId: string;
      callerCwd: string;
      candidateWatchRef?: string;
      supplementalRef?: string;
      noticeRef?: string;
    };
  },
  value: NonNullable<NativeWatchNotification['outbox']>,
): string {
  const locator = JSON.stringify({...route, eventKey: value.key, attemptId: value.attemptId});
  if (new TextEncoder().encode(locator).byteLength > 6144)
    throw new Error('Host notification route exceeds its byte budget.');
  if (route.semantic)
    return `Threadnote watch event. Route=${locator}. Use workflow_task_watch_pr with the semantic runId, callerCwd and typed continuation ref. Inspect first without noticeRef; claim this exact notice with relay and noticeRef. After drift, inspect/stop/work remain available. Persist dispositions before ACK; never use candidate diagnostics as canonical acceptance. Use routed home for this operation.`;
  return `Threadnote watch event. Route=${locator}. Inspect first. Workflow watch: noticeRoute=Route. If terminal/stopped, pending=0, deliveryId=null, work.open=work.blocked=0: no renewal, relay or ACK. Queued/consumedThrough=0 can survive ACK; interrupted monitoring alone is not failure. Else relay Route to claim it; persist disposition before ACK; retain unresolved work. Routed home only here; keep caller cwd.`;
}
