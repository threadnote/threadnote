import {
  CodeGraphScopeRoutingError,
  CODE_GRAPH_SCOPE_ROUTING_EXIT_CODE,
  CODE_GRAPH_ISOLATED_BUILDER_ENV,
} from '@threadnote/graph/scope/routing';
import {Array as EffectArray, Console, Effect, Schema} from 'effect';
import {CliOutput, Command} from 'effect/cli';
import {errorMessage} from '@threadnote/platform/errors';
import {getThreadnoteVersion} from '@threadnote/workspace/runtime-version';
import {ApplicationError} from '@threadnote/platform/errors';
import {codeGraphProjectRetryCommands} from './code_graph/commands/project_retry.js';
import {CliError, inspectCliInvocation, normalizeCliArguments, threadnoteCommand} from './effect/cli.js';
import {unknownSubcommandHelpPresenter} from './effect/cli/help.js';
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
    const version = yield* getThreadnoteVersion();
    const presenter = yield* CliOutput.Presenter;
    const system = yield* SystemInfo;
    const normalized = normalizeCliArguments(arguments_);
    return yield* Command.runWith(threadnoteCommand, {version})(normalized).pipe(
      Effect.provideService(
        CliOutput.Presenter,
        unknownSubcommandHelpPresenter(
          normalized,
          presenter,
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

const cliDiagnosticContext = Effect.fn('threadnote.cliDiagnosticContext')(function* (arguments_: readonly string[]) {
  const invocation = inspectCliInvocation(arguments_);
  if ((!invocation.writeProductionLog && !invocation.writeAnonymousTelemetry) || invocation.operation === undefined) {
    return undefined;
  }
  const system = yield* SystemInfo;
  const home = yield* expandPath(invocation.homeOverride ?? system.environment().THREADNOTE_HOME ?? '~/.threadnote');
  return {
    home,
    operation: invocation.operation,
    telemetryOperation: invocation.telemetryOperation ?? 'unknown',
    writeAnonymousTelemetry: invocation.writeAnonymousTelemetry,
    writeProductionLog: invocation.writeProductionLog,
  };
});
