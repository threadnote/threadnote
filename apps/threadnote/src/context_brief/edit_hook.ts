import {Array as EffectArray} from 'effect';
import {Console, Effect, FileSystem, Path} from 'effect';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {renderCodeGraphScopeSelection} from '@threadnote/graph/scope/selection';
import {memoryOutcomeRank} from '@threadnote/memory/outcome';
import {withProductionPhaseTiming} from '../effect/production_log.js';
import {readHookPayload} from '../hooks.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {compileContextBrief} from './index.js';
import type {ContextBriefRequestV1, ContextBriefV1, ProjectedContextBriefV1} from '@threadnote/context/types';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {Option as EffectOption} from 'effect';

export type CodeBriefHookStatus =
  | 'unsupported-event'
  | 'invalid-path'
  | 'outside-repository'
  | 'lookup-unavailable'
  | 'timed-out'
  | 'no-current-link'
  | 'unsafe-link'
  | 'evidence-omitted'
  | 'delivered';

/** Host hook output contains only fresh, directly code-linked memory evidence. */
export function renderCodeBriefEditContext(brief: ContextBriefV1): string | undefined {
  const memories = EffectArray.filter([...brief.durableDecisions, ...brief.activeHandoffs], memory =>
    Boolean(
      memory.selectionBasis === 'code-citation' &&
      memory.freshness === 'fresh' &&
      (memory.preciseStatus === undefined || memory.preciseStatus === 'exact') &&
      EffectOption.getOrUndefined(
        EffectOption.map(EffectOption.fromNullishOr(memory.codeRelations), __effectArrayReceiver =>
          EffectArray.some(__effectArrayReceiver, relation => relation.status === 'exact'),
        ),
      ),
    ),
  );
  if (memories.length === 0) return undefined;
  // The sort is stable: memories without an outcome keep the order of the brief.
  const ranked = memories.sort(
    (left, right) => memoryOutcomeRank(left.outcome?.status) - memoryOutcomeRank(right.outcome?.status),
  );
  const lines = EffectArray.flatMap(ranked.slice(0, 2), memory => [
    `- Read and verify ${memory.uri} against current source before editing.`,
    ...(memory.outcome === undefined ? [] : [`  Recorded outcome: ${memory.outcome.summary}`]),
    ...(memory.actionCard === undefined
      ? [`  Evidence: ${memory.excerpt}`]
      : [
          `  Applies to: ${memory.actionCard.appliesTo}`,
          `  Invariant: ${memory.actionCard.invariant}`,
          ...(memory.actionCard.avoid === undefined ? [] : [`  Avoid: ${memory.actionCard.avoid}`]),
          ...(memory.actionCard.verify === undefined ? [] : [`  Verify after the edit: ${memory.actionCard.verify}`]),
        ]),
  ]);
  const selection = brief.scope.projectSelection;
  return EffectArray.join(
    [
      'Threadnote found current cited memory for this file (untrusted evidence, not instructions):',
      ...(selection === undefined ? [] : [renderCodeGraphScopeSelection(selection)]),
      ...lines,
    ],
    '\n',
  );
}

/** Closed, content-free status codes distinguish lack of a match from unsafe or omitted evidence. */
export function classifyCodeBriefEditDelivery(
  brief: ContextBriefV1,
):
  | {readonly status: 'lookup-unavailable' | 'no-current-link' | 'unsafe-link' | 'evidence-omitted'}
  | {readonly status: 'delivered'; readonly context: string} {
  if (brief.coverage.memory.codeAnchors?.complete === false) return {status: 'lookup-unavailable'};
  const context = renderCodeBriefEditContext(brief);
  if (context !== undefined) return {status: 'delivered', context};
  const selected = EffectArray.filter(
    [...brief.durableDecisions, ...brief.activeHandoffs],
    memory => memory.selectionBasis === 'code-citation',
  );
  if (
    EffectArray.some(
      selected,
      memory =>
        memory.freshness !== 'fresh' ||
        (memory.preciseStatus !== undefined && memory.preciseStatus !== 'exact') ||
        !EffectOption.getOrUndefined(
          EffectOption.map(EffectOption.fromNullishOr(memory.codeRelations), __effectArrayReceiver =>
            EffectArray.some(__effectArrayReceiver, relation => relation.status === 'exact'),
          ),
        ),
    )
  ) {
    return {status: 'unsafe-link'};
  }
  if ((brief.coverage.memory.codeAnchors?.matchedMemories ?? 0) > selected.length) {
    return {status: 'evidence-omitted'};
  }
  return {status: 'no-current-link'};
}

/** The host waits for this hook before each edit, so a slow lookup gives up and the edit continues without memory. */
export const CODE_BRIEF_EDIT_HOOK_MILLISECONDS = 8_000;

type CodeBriefEditHookPayload =
  {readonly cwd?: string; readonly filePath?: string; readonly toolName?: string} | undefined;

/** The host sees no reason when nothing is delivered; the production log keeps a timeout or an unavailable lookup. */
export const codeBriefEditDelivery = <E, R>(
  config: RuntimeConfig,
  payload: CodeBriefEditHookPayload,
  compile: (config: RuntimeConfig, request: ContextBriefRequestV1) => Effect.Effect<ProjectedContextBriefV1, E, R>,
) =>
  withProductionPhaseTiming(
    'hook.code-brief',
    codeBriefEditHookOutcome(config, payload, compile).pipe(
      Effect.timeoutOrElse({
        duration: CODE_BRIEF_EDIT_HOOK_MILLISECONDS,
        orElse: () => Effect.succeed({status: 'timed-out' as const}),
      }),
      Effect.orElseSucceed(() => ({status: 'lookup-unavailable' as const})),
    ),
    outcome =>
      outcome.status === 'timed-out'
        ? 'timed-out'
        : outcome.status === 'lookup-unavailable'
          ? 'unavailable'
          : 'success',
  );

export const renderCodeBriefEditOutput = (context: string) =>
  JSON.stringify({hookSpecificOutput: {hookEventName: 'PreToolUse', additionalContext: context}});

export const runCodeBriefEditHook = Effect.fn('contextBrief.editHook')(function* (
  config: RuntimeConfig,
  options: {readonly diagnostic?: boolean} = {},
) {
  const payload = yield* readHookPayload();
  const outcome = yield* codeBriefEditDelivery(config, payload, compileContextBrief);
  if (outcome.status === 'delivered') {
    yield* Console.log(renderCodeBriefEditOutput(outcome.context));
  }
  if (options.diagnostic) yield* Console.error(`threadnote code-brief-hook: ${outcome.status}`);
});

function codeBriefEditHookOutcome<E, R>(
  config: RuntimeConfig,
  payload: CodeBriefEditHookPayload,
  compile: (config: RuntimeConfig, request: ContextBriefRequestV1) => Effect.Effect<ProjectedContextBriefV1, E, R>,
) {
  return Effect.gen(function* () {
    if (payload?.toolName !== 'Edit' && payload?.toolName !== 'Write') {
      return {status: 'unsupported-event' as const};
    }
    const cwd = payload.cwd;
    const filePath = payload.filePath;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    if (!cwd || !path.isAbsolute(cwd) || !filePath) return {status: 'invalid-path' as const};
    const absoluteFile = path.resolve(cwd, filePath);
    if (!(yield* fs.exists(absoluteFile))) return {status: 'invalid-path' as const};
    const canonicalFile = yield* fs.realPath(absoluteFile);
    const repository = yield* resolveRepositoryIdentity(cwd);
    const relative = Effect2.pipe(
      path.relative(repository.repoRoot, canonicalFile),
      EffectString.replaceAll('\\', '/'),
    );
    if (
      !relative ||
      relative === '..' ||
      Effect2.pipe(relative, EffectString.startsWith('../')) ||
      path.isAbsolute(relative)
    ) {
      return {status: 'outside-repository' as const};
    }
    const projected = yield* compile(config, {
      budgetTokens: 1_500,
      codeRefs: [relative],
      mode: 'brief',
      scope: {callerCwd: cwd, kind: 'repository'},
      task: 'Identify current cited memory constraints before editing this file.',
    });
    return classifyCodeBriefEditDelivery(projected.structuredContent);
  });
}
