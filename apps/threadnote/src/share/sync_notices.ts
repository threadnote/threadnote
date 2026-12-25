import {Array as EffectArray, Clock, Effect, Predicate, Record as EffectRecord, String as EffectString} from 'effect';
import type {ShareRuntime} from '../types.js';
import {parseJsonConfigObject, readFileIfExists} from '../utils.js';
import {pathJoin, readTeamsFile, rm, shownText, writeShareStateFile} from './core.js';

/**
 * `leftovers`: copies of purged text that a sync could not delete, one on each line, and the user must delete them.
 * `replaced`: the folders with the hand edits that an automatic sync took back.
 */
export type ShareSyncReport = 'leftovers' | 'replaced';

/**
 * Why the automatic sync of a team did not bring its notes up to date. A background worker runs that sync, so its
 * warnings reach nobody by themselves: a read shows the newest one of each team, and so does doctor.
 */
export interface ShareSyncNotice {
  /** The sync worked, but the user must hear what it did. */
  readonly report?: ShareSyncReport | undefined;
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

/**
 * The key of a report. A sync gives it once, so only a manual sync, which prints it for the user, ends this notice. A
 * team name has no colon.
 */
export const reportKey = (team: string, report: ShareSyncReport) => `${team}:${report}`;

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
    const [team = '', name] = EffectString.split(':')(key);
    const report = name === 'leftovers' || name === 'replaced' ? name : undefined;
    return typeof message === 'string' && EffectRecord.has(configured, team) && teams?.includes(team) !== false
      ? [{message: shownText(message), report, team}]
      : [];
  });
});

export const readShareReport = (config: ShareRuntime, team: string, report: ShareSyncReport) =>
  Effect.map(Effect.flatMap(noticesPath(config), readEntries), entries =>
    EffectArray.flatMap(entries, ([key, message]) =>
      key === reportKey(team, report) && typeof message === 'string'
        ? EffectArray.map(EffectString.split('\n')(message), shownText)
        : [],
    ),
  );

/** Short, with the newest folder first: an agent read has room for about 140 bytes. */
export const replacedEdits = (folders: string) => `A team sync replaced hand edits. Copies: ${folders}`;

const format = ({message, report, team}: ShareSyncNotice) => {
  const end = `run \`threadnote share sync --team ${team}\` to end this warning.`;
  if (report === 'leftovers') return `Purged text can still be on this computer. ${message} Then ${end}`;
  if (report === 'replaced') return `${replacedEdits(message)}. When you have what you need, ${end}`;
  return `Notes of shared team "${team}" can be out of date. ${EffectString.trim(message)}`;
};

/**
 * The lines for a read of an agent session: each notice once, and again when it changed. An agent read has room for about
 * 140 bytes, so the line of a sync that stopped names only the teams and the command that gives the reason.
 */
export const shareSyncNoticesForSession = (config: ShareRuntime, teams?: readonly string[]) =>
  readShareSyncNotices(config, teams).pipe(
    Effect.map(all => {
      const notices = EffectArray.filter(all, notice => notice.report !== 'leftovers');
      const shown = shownHere.get(config.agentContextHome) ?? [];
      // A notice that went away and comes back is new.
      shownHere.set(config.agentContextHome, notices);
      const next = EffectArray.filter(
        notices,
        ({message, report, team}) =>
          !EffectArray.some(shown, old => message === old.message && report === old.report && team === old.team),
      );
      const names = EffectArray.flatMap(next, ({report, team}) => (report === undefined ? [team] : []));
      return [
        ...(names.length === 0
          ? []
          : [
              `Notes can be old: the automatic sync stopped. Run \`threadnote share sync\`. Shared team: ${EffectArray.join(names, ', ')}.`,
            ]),
        ...EffectArray.flatMap(next, ({message, report}) => (report === undefined ? [] : [replacedEdits(message)])),
      ];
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
    const keyOf = ({report, team}: ShareSyncNotice) => (report === undefined ? team : reportKey(team, report));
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
