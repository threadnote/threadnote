import {Effect, FileSystem, Path, Schema} from 'effect';
import {SecureRandom} from 'effect/crypto';
import * as EffectString from 'effect/String';
import {replaceFileWithReaders} from '@threadnote/platform/file/replace';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {SystemInfo} from '@threadnote/platform/system';

/** Overrides the stored setting for one process and its children: `on` or `off`. */
export const CODE_GRAPH_ENV = 'THREADNOTE_CODE_GRAPH';

/** Only a person at a terminal reads this: agents get no graph wording while the graph is off. */
export const CODE_GRAPH_OFF_TERMINAL_HINT = 'The code graph is off. To turn it on, run: threadnote graph enable';

const CodeGraphSetting = Schema.fromJsonString(Schema.Struct({enabled: Schema.Boolean, version: Schema.Literal(1)}));

const settingPath = Effect.fn('codeGraphSetting.path')(function* (home: string) {
  return (yield* Path.Path).join(home, 'code-graph.json');
});

/** The graph is on only when the user turned it on. A missing or unreadable setting keeps it off. */
export const isCodeGraphOn = Effect.fn('codeGraphSetting.isOn')(function* (home: string) {
  const override = EffectString.toLowerCase(EffectString.trim((yield* SystemInfo).environment()[CODE_GRAPH_ENV] ?? ''));
  if (override === 'on' || override === 'off') return override === 'on';
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(yield* settingPath(home)).pipe(
    Effect.flatMap(Schema.decodeEffect(CodeGraphSetting)),
    Effect.map(setting => setting.enabled),
    Effect.orElseSucceed(() => false),
  );
});

export const writeCodeGraphSetting = Effect.fn('codeGraphSetting.write')(function* (home: string, enabled: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* settingPath(home);
  const temporary = `${file}.${yield* (yield* SecureRandom.SecureRandom).uuidV4()}.tmp`;
  yield* fs.makeDirectory(home, {recursive: true});
  yield* fs
    .writeFileString(temporary, `${JSON.stringify({enabled, version: 1})}\n`, {flag: 'wx', mode: 0o600})
    .pipe(
      Effect.andThen(replaceFileWithReaders(temporary, file)),
      Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)),
    );
});

/**
 * A request for graph-only behavior while the graph is off. Agents read this message, so it names no graph and no way
 * to turn the graph on. The CLI adds CODE_GRAPH_OFF_TERMINAL_HINT for a person at a terminal.
 */
export class CodeGraphOffError extends Schema.TaggedError<CodeGraphOffError, {readonly brand: unique symbol}>()(
  'CodeGraphOffError',
  {message: Schema.String},
) {
  static of(feature: string): CodeGraphOffError {
    return CodeGraphOffError.make({message: `${feature} is not available in this setup.`});
  }
}

/** Fails while the graph of this home is off. */
export const requireCodeGraphOn = Effect.fn('codeGraphSetting.require')(function* (home: string, feature: string) {
  if (!(yield* isCodeGraphOn(home))) return yield* CodeGraphOffError.of(feature);
});

/** A command that builds or reads a graph. While the graph is off, it tells how to turn it on. */
export const whenCodeGraphOn =
  <E, R>(command: (config: RuntimeConfig) => Effect.Effect<void, E, R>) =>
  (config: RuntimeConfig): Effect.Effect<void, E | CodeGraphOffError, R> =>
    codeGraphEnabled(config) ? command(config) : Effect.fail(CodeGraphOffError.of('This command'));
