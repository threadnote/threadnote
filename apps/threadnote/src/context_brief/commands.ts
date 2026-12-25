import {Console, Effect} from 'effect';
import {writeFinalCliOutput} from '../effect/cli/output.js';
import {SystemInfo} from '@threadnote/platform/system';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {briefEarlierProjectNotice} from '../memory/earlier_project.js';
import {compileContextBrief, compileContextBriefNavigation} from './index.js';
import {otherUserNotesForBrief} from '../other_user_notes.js';
import {CONTEXT_BRIEF_NAVIGATION_MODE} from '@threadnote/context/navigation/request';
import type {ContextBriefDetail, ContextBriefMode} from '@threadnote/context/types';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export const CONTEXT_BRIEF_CWD_OPTION = {
  name: 'cwd',
} as const;

export interface RunContextBriefOptionsV1 {
  readonly budgetTokens?: number;
  readonly codeRefs?: readonly string[];
  /** Navigate only. */
  readonly continuation?: string;
  readonly cwd?: string;
  readonly detail?: ContextBriefDetail;
  readonly json?: boolean;
  readonly mode?: ContextBriefMode | typeof CONTEXT_BRIEF_NAVIGATION_MODE;
  readonly project?: string;
  readonly surface?: string;
  readonly task: string;
  readonly workset?: string;
}

export const runContextBrief = Effect.fn('contextBrief.command.compile')(function* (
  config: RuntimeConfig,
  options: RunContextBriefOptionsV1,
) {
  const workset = Effect2.pipe(options.workset, effectOptionalString =>
    effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
  );
  const cwd =
    Effect2.pipe(options.cwd, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    ) || (yield* SystemInfo).currentDirectory();
  const scope = workset
    ? {
        kind: 'workset' as const,
        name: workset,
        // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The optional-chain guard narrows `options.project` for the property value.
        ...(options.project?.trim() ? {project: options.project.trim()} : {}),
      }
    : {
        callerCwd: cwd,
        kind: 'repository' as const,
        // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The optional-chain guard narrows `options.project` for the property value.
        ...(options.project?.trim() ? {project: options.project.trim()} : {}),
      };
  // Without the graph, navigate gives the normal brief, as trace and impact do.
  const mode =
    options.mode === CONTEXT_BRIEF_NAVIGATION_MODE && !codeGraphEnabled(config) ? ('brief' as const) : options.mode;
  const shared = {
    ...(options.budgetTokens === undefined ? {} : {budgetTokens: options.budgetTokens}),
    codeRefs: options.codeRefs ?? [],
    ...(options.detail === undefined ? {} : {detail: options.detail}),
    // Navigate --json prints the dual projection, the same structured answer as MCP responseFormat dual.
    responseFormat:
      options.json === true && mode === CONTEXT_BRIEF_NAVIGATION_MODE ? ('dual' as const) : ('agent' as const),
    scope,
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The optional-chain guard narrows `options.surface` for the property value.
    ...(options.surface?.trim() ? {surface: options.surface.trim()} : {}),
    task: options.task,
  };
  const continuation =
    options.continuation === undefined ? {} : {continuation: {token: options.continuation, focus: 'effects'}};
  // The strict Context Brief parser rejects `continuation` for the other modes, as the MCP surface does.
  const projected =
    mode === CONTEXT_BRIEF_NAVIGATION_MODE
      ? yield* compileContextBriefNavigation(config, {...shared, mode: CONTEXT_BRIEF_NAVIGATION_MODE, ...continuation})
      : yield* compileContextBrief(config, {
          ...shared,
          ...(mode === undefined ? {} : {mode}),
          ...continuation,
        });
  const otherNotes = yield* otherUserNotesForBrief(config, projected.structuredContent);
  if (otherNotes !== undefined) yield* Console.warn(`WARN ${otherNotes}`);
  const earlierProject =
    scope.kind === 'workset'
      ? undefined
      : yield* briefEarlierProjectNotice(
          config,
          {callerCwd: cwd, cli: true, project: scope.project},
          projected.structuredContent,
        );
  if (earlierProject !== undefined) yield* Console.warn(earlierProject);
  yield* writeFinalCliOutput(
    options.json ? JSON.stringify(projected.structuredContent) : Effect2.pipe(projected.text, EffectString.trimEnd),
  );
});
