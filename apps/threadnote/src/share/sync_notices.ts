import {Array as EffectArray, Clock, Effect, Predicate, Record as EffectRecord, String as EffectString} from 'effect';
import {redactCredentialText} from '@threadnote/platform/scrubber';
import {SystemInfo} from '@threadnote/platform/system';
import type {ShareRuntime} from '../types.js';
import {parseJsonConfigObject, readFileIfExists} from '../utils.js';
import {mkdir, pathDirname, pathJoin, readTeamsFile, rename, rm, shownText, writeFile} from './core.js';

/**
 * Why the automatic sync of a team did not bring its notes up to date. A background worker runs that sync, so its
 * warnings reach nobody by themselves: a read shows the newest one of each team, and so does doctor.
 */
export interface ShareSyncNotice {
  readonly team: string;
  readonly message: string;
}

const VERSION = 1;
/** Each CLI command is a process of its own, so the time stands in for the session. */
const CLI_REPEAT_MILLISECONDS = 60 * 60 * 1000;
/** What this process, for example the MCP server of one agent session, showed already. */
const shownHere = new Set<string>();

const noticesPath = (config: ShareRuntime) => pathJoin(config.agentContextHome, 'share', 'sync-notices.json');
const shownPath = (config: ShareRuntime) => pathJoin(config.agentContextHome, 'share', 'sync-notices-shown.json');

const readEntries = Effect.fn('share.readSyncNoticeEntries')(function* (file: string) {
  const parsed = parseJsonConfigObject((yield* readFileIfExists(file)) ?? '');
  return parsed?.version === VERSION && Predicate.isObject(parsed.teams) ? EffectRecord.toEntries(parsed.teams) : [];
});

const writeEntries = Effect.fn('share.writeSyncNoticeEntries')(function* (
  file: string,
  teams: Readonly<Record<string, unknown>>,
) {
  if (EffectRecord.isEmptyReadonlyRecord(teams)) return yield* rm(file, {force: true});
  const temporary = `${file}.${(yield* SystemInfo).processId}.tmp`;
  yield* mkdir(yield* pathDirname(file), {mode: 0o700, recursive: true});
  yield* writeFile(temporary, `${JSON.stringify({teams, version: VERSION})}\n`, {encoding: 'utf8', mode: 0o600});
  yield* rename(temporary, file);
});

/**
 * Records the outcome of a sync for each team that it checked; `undefined` clears the notice. Runs in the shared
 * repository lock. A failure here must not fail the sync.
 */
export const recordShareSyncNotices = (config: ShareRuntime, outcomes: ReadonlyMap<string, string | undefined>) =>
  Effect.gen(function* () {
    if (outcomes.size === 0) return;
    const file = yield* noticesPath(config);
    const before = yield* readEntries(file);
    const teams = EffectRecord.filter(
      EffectRecord.fromEntries<readonly [string, unknown]>([...before, ...outcomes]),
      Predicate.isString,
    );
    if (JSON.stringify(teams) !== JSON.stringify(EffectRecord.fromEntries(before))) yield* writeEntries(file, teams);
  }).pipe(Effect.ignore);

/** The newest notice of each configured team. Its text can come from Git or the remote. */
export const readShareSyncNotices = Effect.fn('share.readSyncNotices')(function* (
  config: ShareRuntime,
  teams?: readonly string[],
) {
  const entries = yield* readEntries(yield* noticesPath(config));
  if (entries.length === 0) return [];
  const configured = (yield* readTeamsFile(config)).teams;
  return EffectArray.flatMap(entries, ([team, message]): readonly ShareSyncNotice[] =>
    typeof message === 'string' && EffectRecord.has(configured, team) && teams?.includes(team) !== false
      ? [{message: shownText(redactCredentialText(message)), team}]
      : [],
  );
});

const format = ({message, team}: ShareSyncNotice) =>
  `Notes of shared team "${team}" can be out of date. ${EffectString.trim(message)}`;

/**
 * The line for a read of an agent session: each notice once, and again when it changed. An agent read has room for about
 * 140 bytes, so the line names only the teams and the command that gives the reason.
 */
export const shareSyncNoticesForSession = (config: ShareRuntime, teams?: readonly string[]) =>
  readShareSyncNotices(config, teams).pipe(
    Effect.map(notices => {
      const key = ({message, team}: ShareSyncNotice) => JSON.stringify([config.agentContextHome, team, message]);
      const next = EffectArray.filter(notices, notice => !shownHere.has(key(notice)));
      for (const notice of next) shownHere.add(key(notice));
      const names = EffectArray.join(
        EffectArray.map(next, ({team}) => team),
        ', ',
      );
      return next.length === 0
        ? []
        : [`Notes can be old: the automatic sync stopped. Run \`threadnote share sync\`. Shared team: ${names}.`];
    }),
    Effect.orElseSucceed((): readonly string[] => []),
  );

/** The lines for a CLI read: each notice once in an hour, and again when it changed. */
export const shareSyncNoticesForCli = (config: ShareRuntime) =>
  Effect.gen(function* () {
    const notices = yield* readShareSyncNotices(config);
    if (notices.length === 0) return [];
    const now = yield* Clock.currentTimeMillis;
    const file = yield* shownPath(config);
    const shown = new Map(yield* readEntries(file));
    const isShown = ({message, team}: ShareSyncNotice) => {
      const entry = shown.get(team);
      return (
        Predicate.isObject(entry) &&
        'at' in entry &&
        'message' in entry &&
        entry.message === message &&
        typeof entry.at === 'number' &&
        now - entry.at >= 0 &&
        now - entry.at < CLI_REPEAT_MILLISECONDS
      );
    };
    const next = EffectArray.filter(notices, notice => !isShown(notice));
    if (next.length > 0)
      yield* writeEntries(file, {
        ...EffectRecord.fromEntries(shown),
        ...EffectRecord.fromEntries(EffectArray.map(next, ({message, team}) => [team, {at: now, message}])),
      }).pipe(Effect.ignore);
    return EffectArray.map(next, format);
  }).pipe(Effect.orElseSucceed((): readonly string[] => []));

/** The doctor check, only when a team has a notice. */
export const shareSyncDoctorChecks = Effect.fn('share.syncDoctorChecks')(function* (config: ShareRuntime) {
  return EffectArray.map(yield* readShareSyncNotices(config), notice => ({
    detail: format(notice),
    name: `shared team sync (${notice.team})`,
    status: 'warn' as const,
  }));
});
