import {
  CodeGraphScopeRoutingError,
  CODE_GRAPH_SCOPE_ROUTING_EXIT_CODE,
  CODE_GRAPH_ISOLATED_BUILDER_ENV,
} from '@threadnote/graph/scope/routing';
import {Array as EffectArray, Console, Effect, Schema} from 'effect';
import {CliOutput, Command} from 'effect/cli';
import {errorMessage} from '@threadnote/platform/errors';
import {getThreadnoteVersion} from '@threadnote/workspace/runtime-version';
import {ApplicationError, applicationError} from '@threadnote/platform/errors';
import {removedCursorCloudModeError} from './cursor/profile.js';
import {codeGraphProjectRetryCommands} from './code_graph/commands/project_retry.js';
import {CliError, inspectCliInvocation, normalizeCliArguments, threadnoteCommand} from './effect/cli.js';
import {CODE_GRAPH_OFF_TERMINAL_HINT, CodeGraphOffError, isCodeGraphOn} from './code_graph/setting.js';
import {graphAwareHelpPresenter} from './effect/cli/graph_help.js';
import {unknownSubcommandHelpPresenter} from './effect/cli/help.js';
import {unknownCommandPresenter} from './effect/cli/unknown_command.js';
import {initializeCliUi} from './cli_ui.js';
import {SystemInfo} from '@threadnote/platform/system';
import {withProductionLogging} from './effect/production_log.js';
import {expandPath} from '@threadnote/platform/paths';
import {withAnonymousTelemetry} from './effect/telemetry.js';
import {
  CODE_GRAPH_REFRESH_DEMAND_SUPERSEDED_EXIT_CODE,
  CodeGraphRefreshDemandSuperseded,
} from '@threadnote/graph/refresh/demand';

export const cliEffect = (arguments_: readonly string[]) => {
  const failureExitCode = inspectCliInvocation(arguments_).failureExitCode ?? 1;
  const program = Effect.gen(function* () {
    yield* initializeCliUi();
    const removedMode = removedCursorCloudModeError(inspectCliInvocation(arguments_).cursorCloudMode);
    if (removedMode) return yield* applicationError('select the Cursor Cloud mode', new Error(removedMode));
    const version = yield* getThreadnoteVersion();
    const presenter = yield* CliOutput.Presenter;
    const system = yield* SystemInfo;
    const normalized = normalizeCliArguments(arguments_);
    const graphOn = invocationHome(inspectCliInvocation(arguments_).homeOverride).pipe(
      Effect.flatMap(isCodeGraphOn),
      Effect.provide(yield* Effect.context<Effect.Services<ReturnType<typeof isCodeGraphOn>>>()),
    );
    return yield* Command.runWith(threadnoteCommand, {version})(normalized).pipe(
      Effect.provideService(
        CliOutput.Presenter,
        unknownSubcommandHelpPresenter(
          normalized,
          graphAwareHelpPresenter(unknownCommandPresenter(presenter), graphOn),
          Effect.sync(() => system.setExitCode(failureExitCode)),
        ),
      ),
    );
  });
  const loggedProgram = cliDiagnosticContext(arguments_).pipe(
    Effect.matchEffect({
      onFailure: () => program,
      onSuccess: context =>
        context === undefined
          ? program
          : context.writeAnonymousTelemetry
            ? withAnonymousTelemetry(
                {component: 'cli', operation: context.telemetryOperation},
                context.writeProductionLog
                  ? withProductionLogging(context.home, {component: 'cli', operation: context.operation}, program)
                  : program,
              )
            : context.writeProductionLog
              ? withProductionLogging(context.home, {component: 'cli', operation: context.operation}, program)
              : program,
    }),
  );
  return loggedProgram.pipe(
    Effect.catchDefect(defect =>
      Effect.gen(function* () {
        yield* Console.error(errorMessage(defect));
        const system = yield* SystemInfo;
        yield* Effect.sync(() => system.setExitCode(failureExitCode));
      }),
    ),
    Effect.tapError(error =>
      CliError.isCliError(error)
        ? Effect.void
        : Effect.gen(function* () {
            const cause = Schema.is(ApplicationError)(error) ? error.cause : error;
            yield* Console.error(errorMessage(cause));
            const {operation} = inspectCliInvocation(arguments_);
            const system = yield* SystemInfo;
            if (Schema.is(CodeGraphOffError)(cause) && system.stderrIsTTY === true)
              yield* Console.error(CODE_GRAPH_OFF_TERMINAL_HINT);
            // Only these commands read `--project` as a graph project. The parent of an isolated builder reads its output.
            if (
              (operation !== 'graph' && operation !== 'context') ||
              system.environment()[CODE_GRAPH_ISOLATED_BUILDER_ENV] === '1'
            )
              return;
            const commands = codeGraphProjectRetryCommands(cause, arguments_);
            if (commands.length > 0) yield* Console.error(`Run one of:\n  ${EffectArray.join(commands, '\n  ')}`);
          }),
    ),
    Effect.catch(error =>
      Effect.flatMap(SystemInfo, system =>
        Effect.sync(() =>
          system.setExitCode(
            Schema.is(CodeGraphRefreshDemandSuperseded)(error)
              ? CODE_GRAPH_REFRESH_DEMAND_SUPERSEDED_EXIT_CODE
              : Schema.is(CodeGraphScopeRoutingError)(error) &&
                  system.environment()[CODE_GRAPH_ISOLATED_BUILDER_ENV] === '1' &&
                  inspectCliInvocation(arguments_).telemetryOperation === 'graph.index'
                ? CODE_GRAPH_SCOPE_ROUTING_EXIT_CODE
                : failureExitCode,
          ),
        ),
      ),
    ),
  );
};

/** The Threadnote home of one invocation. */
const invocationHome = Effect.fn('threadnote.invocationHome')(function* (override: string | undefined) {
  return yield* expandPath(override ?? (yield* SystemInfo).environment().THREADNOTE_HOME ?? '~/.threadnote');
});

const cliDiagnosticContext = Effect.fn('threadnote.cliDiagnosticContext')(function* (arguments_: readonly string[]) {
  const invocation = inspectCliInvocation(arguments_);
  if ((!invocation.writeProductionLog && !invocation.writeAnonymousTelemetry) || invocation.operation === undefined) {
    return undefined;
  }
  const home = yield* invocationHome(invocation.homeOverride);
  return {
    home,
    operation: invocation.operation,
    telemetryOperation: invocation.telemetryOperation ?? 'unknown',
    writeAnonymousTelemetry: invocation.writeAnonymousTelemetry,
    writeProductionLog: invocation.writeProductionLog,
  };
});
