import type {RuntimeConfig} from '@threadnote/workspace/config';
import {Effect} from 'effect';
import * as EffectRecord from 'effect/Record';
import {fail} from './task_action_helpers.js';
import type {NativeTaskActionRequest} from './task_actions.js';
import {readNativeTaskNoticeView} from './task.js';

const cardCommands: ReadonlySet<string> = new Set(['begin', 'resume', 'reopen', 'reconcile', 'extend-review-budget']);

/**
 * The taskRef of a request. A command that acts on the current card takes that card's reference when the caller gives
 * none; a given reference is kept as it is, so a stale one is still refused.
 */
export const requestTaskRef = <E, R>(
  request: NativeTaskActionRequest,
  view: () => Effect.Effect<{readonly taskRef?: string | undefined}, E, R>,
) => {
  const given = 'taskRef' in request ? request.taskRef : undefined;
  return given === undefined && cardCommands.has(request.command)
    ? view().pipe(Effect.map(card => card.taskRef ?? ''))
    : Effect.succeed(given ?? '');
};

/** Inspect a watch from the route of an arrived notice, before the caller has any other watch reference. */
export const inspectNativeTaskNotice = (
  config: RuntimeConfig,
  request: Extract<NativeTaskActionRequest, {command: 'watch-pr'}>,
) =>
  Effect.gen(function* () {
    const {command: _command, operation, runId, callerCwd, phaseId, noticeRoute, dispositions = [], ...rest} = request;
    const others: Readonly<Record<string, unknown>> = rest;
    // The CLI always sends its dispositions list, which is empty for an inspect.
    if (
      operation !== 'inspect' ||
      runId === undefined ||
      dispositions.length > 0 ||
      EffectRecord.keys(others).length > 0
    )
      return yield* fail(
        'invalid-request',
        'Send noticeRoute only with operation inspect, runId, callerCwd and an optional phaseId.',
      );
    return yield* readNativeTaskNoticeView(config, {
      runId,
      callerCwd,
      noticeRoute,
      ...(phaseId === undefined ? {} : {phaseId}),
    });
  });
