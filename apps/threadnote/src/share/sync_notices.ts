import {Array as EffectArray, Clock, Effect, Predicate, Record as EffectRecord, String as EffectString} from 'effect';
import type {ShareRuntime} from '../types.js';
import {parseJsonConfigObject, readFileIfExists} from '../utils.js';
import {pathJoin, readTeamsFile, rm, shownText, writeShareStateFile} from './core.js';

/**
 * Why the automatic sync of a team did not bring its notes up to date. A background worker runs that sync, so its
 * warnings reach nobody by themselves: a read shows the newest one of each team, and so does doctor.
 */
export interface ShareSyncNotice {
  /** The sync worked, but it names copies of purged text that the user must delete. */
  readonly leftovers: boolean;
  readonly team: string;
  readonly message: string;
}

const VERSION = 1;
/** Each CLI command is a process of its own, so the time stands in for the session. */
const CLI_REPEAT_MILLISECONDS = 60 * 60 * 1000;
/** The notices of each home that this process, for example the MCP server of one agent session, showed already. */
const shownHere = new Map<string, readonly ShareSyncNotice[]>();

const noticesPath = (config: ShareRuntime) => pathJoin(config.agentContextHome, 'share', 'sync-notices.json');
const cliShownPath = (config: ShareRuntime) => pathJoin(config.agentContextHome, 'share', 'sync-notices-shown.json');

const LEFTOVERS = ':leftovers';
/**
 * The key of the copies that a sync after a purge could not delete, one on each line. A sync names them once, so only a
 * manual sync, which prints them for the user, ends this notice. A team name has no colon.
 */
export const leftoversOf = (team: string) => `${team}${LEFTOVERS}`;

const readEntries = Effect.fn('share.readSyncNoticeEntries')(function* (file: string) {
  const parsed = parseJsonConfigObject((yield* readFileIfExists(file)) ?? '');
  return parsed?.version === VERSION && Predicate.isObject(parsed.teams) ? EffectRecord.toEntries(parsed.teams) : [];
});

const writeEntries = Effect.fn('share.writeSyncNoticeEntries')(function* (
  file: string,
  teams: Readonly<Record<string, unknown>>,
) {
  yield* EffectRecord.isEmptyReadonlyRecord(teams)
    ? rm(file, {force: true})
    : writeShareStateFile(file, {teams, version: VERSION});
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
  return EffectArray.flatMap(entries, ([key, message]): readonly ShareSyncNotice[] => {
    const leftovers = EffectString.endsWith(LEFTOVERS)(key);
    const team = leftovers ? EffectString.slice(0, -LEFTOVERS.length)(key) : key;
    return typeof message === 'string' && EffectRecord.has(configured, team) && teams?.includes(team) !== false
      ? [{leftovers, message: shownText(message), team}]
      : [];
  });
});

export const readShareLeftovers = (config: ShareRuntime, team: string) =>
  Effect.map(Effect.flatMap(noticesPath(config), readEntries), entries =>
    EffectArray.flatMap(entries, ([key, message]) =>
      key === leftoversOf(team) && typeof message === 'string'
        ? EffectArray.map(EffectString.split('\n')(message), shownText)
        : [],
    ),
  );

const format = ({leftovers, message, team}: ShareSyncNotice) =>
  leftovers
    ? `Purged text can still be on this computer. ${message} Then run \`threadnote share sync --team ${team}\` to end this warning.`
    : `Notes of shared team "${team}" can be out of date. ${EffectString.trim(message)}`;

/**
 * The line for a read of an agent session: each notice once, and again when it changed. An agent read has room for about
 * 140 bytes, so the line names only the teams and the command that gives the reason.
 */
export const shareSyncNoticesForSession = (config: ShareRuntime, teams?: readonly string[]) =>
  readShareSyncNotices(config, teams).pipe(
    Effect.map(all => {
      const notices = EffectArray.filter(all, notice => !notice.leftovers);
      const shown = shownHere.get(config.agentContextHome) ?? [];
      // A notice that went away and comes back is new.
      shownHere.set(config.agentContextHome, notices);
      const next = EffectArray.filter(
        notices,
        notice => !EffectArray.some(shown, ({message, team}) => message === notice.message && team === notice.team),
      );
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
    const file = yield* cliShownPath(config);
    const shown = new Map(yield* readEntries(file));
    const keyOf = ({leftovers, team}: ShareSyncNotice) => (leftovers ? leftoversOf(team) : team);
    const isShown = (notice: ShareSyncNotice) => {
      const entry = shown.get(keyOf(notice));
      return (
        Predicate.isObject(entry) &&
        'at' in entry &&
        'message' in entry &&
        entry.message === notice.message &&
        typeof entry.at === 'number' &&
        now - entry.at >= 0 &&
        now - entry.at < CLI_REPEAT_MILLISECONDS
      );
    };
    const next = EffectArray.filter(notices, notice => !isShown(notice));
    if (next.length > 0)
      yield* writeEntries(file, {
        ...EffectRecord.fromEntries(shown),
        ...EffectRecord.fromEntries(
          EffectArray.map(next, notice => [keyOf(notice), {at: now, message: notice.message}]),
        ),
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
