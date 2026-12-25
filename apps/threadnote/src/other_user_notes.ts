import {Array as EffectArray, Console, Effect, FileSystem, Order, Path, Result} from 'effect';
import * as Effect2 from 'effect';
import * as EffectString from 'effect/String';
import {SystemInfo} from '@threadnote/platform/system';
import {uriSegment} from '@threadnote/store/resource-segment';
import {threadnoteStorageLayout} from '@threadnote/store/layout';
import type {RuntimeConfig} from '@threadnote/workspace/config';

type NotesOwner = Pick<RuntimeConfig, 'account' | 'agentContextHome' | 'user'>;

const MAX_NAMED_USERS = 3;
/** Deeper than each folder that Threadnote writes; it also ends a loop of linked folders. */
const MAX_FOLDER_DEPTH = 12;

/** A note file, by its name or path. The other Markdown files are generated. */
const isNoteFile = (name: string) =>
  Effect2.pipe(name, EffectString.endsWith('.md')) &&
  !Effect2.pipe(name, EffectString.endsWith('.summary.md')) &&
  !Effect2.pipe(name, EffectString.endsWith('.overview.md'));

/**
 * Counts note files by name, up to `limit`. It opens no note. A folder that cannot be read has none.
 * `ignoredFolder` is a folder directly in `directory`.
 */
const countNotes: (
  directory: string,
  limit: number,
  ignoredFolder?: string,
  depth?: number,
) => Effect.Effect<number, never, FileSystem.FileSystem | Path.Path> = Effect.fn('otherUserNotes.count')(function* (
  directory: string,
  limit: number,
  ignoredFolder?: string,
  depth = 0,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): string[] => []));
  const [notes, folders] = EffectArray.partition(names, name =>
    isNoteFile(name) ? Result.succeed(name) : Result.fail(name),
  );
  let count = notes.length;
  if (depth >= MAX_FOLDER_DEPTH) return count;
  for (const folder of folders) {
    if (count >= limit) break;
    if (folder === ignoredFolder) continue;
    count += yield* countNotes(path.join(directory, folder), limit - count, undefined, depth + 1);
  }
  return count;
});

/**
 * Notes are separated by user name. With a new user name, all notes seem to be lost, so this finding names their owner.
 * When the current user has an own note, only `always` gives a finding. The check for it stops at the first one. A
 * synced note of a team is not an own note.
 */
const findOtherUserNotes = Effect.fn('otherUserNotes.find')(function* (config: NotesOwner, always = false) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const current = uriSegment(config.user);
  const notesOf = (user: string) =>
    threadnoteStorageLayout(path, config.agentContextHome, config.account, user).userMemoriesRoot;
  const hasOwnNotes = (yield* countNotes(notesOf(current), 1, 'shared')) > 0;
  if (hasOwnNotes && !always) return undefined;
  const users = yield* fs
    .readDirectory(path.dirname(path.dirname(notesOf(current))))
    .pipe(Effect.orElseSucceed((): string[] => []));
  const owners: {readonly count: number; readonly user: string}[] = [];
  for (const user of users) {
    // THREADNOTE_USER can select only a folder that has the form of a user name.
    if (user === current || uriSegment(user) !== user) continue;
    const count = yield* countNotes(notesOf(user), Number.POSITIVE_INFINITY);
    if (count > 0) owners.push({count, user});
  }
  if (owners.length === 0) return undefined;
  const windows = (yield* SystemInfo).platform === 'win32';
  // A variable of one terminal is not enough: a later setup or repair writes the user of its own terminal.
  const steps = (user: string) =>
    (windows
      ? `run \`setx THREADNOTE_USER ${user}\`. `
      : `add \`export THREADNOTE_USER=${user}\` to your shell profile. `) +
    'Open a new terminal, run `threadnote repair`, then restart your agents.';
  const start = `The current user "${current}" has no own notes in this home.`;
  const sorted = EffectArray.sort(
    owners,
    Order.mapInput(Order.flip(Order.Number), (owner: {readonly count: number}) => owner.count),
  );
  const named = EffectArray.map(sorted.slice(0, MAX_NAMED_USERS), ({count, user}) => `"${user}" (${count})`);
  const more = owners.length - named.length;
  const list = `${EffectArray.join(named, ', ')}${more > 0 ? ` and ${more} more` : ''}`;
  if (hasOwnNotes)
    return {
      hasOwnNotes,
      finding: `This home also has notes of ${list}. This is correct if more than one person uses it.`,
      steps:
        'If they are yours, see "Home or migration problems" in https://github.com/threadnote/threadnote/blob/main/docs/troubleshooting.md',
    };
  if (owners.length === 1) {
    const [{count, user}] = owners;
    return {
      hasOwnNotes,
      finding: `${start} ${count} ${count === 1 ? 'note belongs' : 'notes belong'} to user "${user}".`,
      steps: `To use ${count === 1 ? 'it' : 'them'}, ${steps(user)}`,
    };
  }
  return {
    hasOwnNotes,
    finding: `${start} Other users have notes: ${list}.`,
    steps: `To use the notes of one user, for example "${sorted[0].user}", ${steps(sorted[0].user)}`,
  };
});

export const otherUserNotesText = (config: NotesOwner) =>
  Effect.map(findOtherUserNotes(config), found =>
    found === undefined ? undefined : `${found.finding} ${found.steps}`,
  );

export const warnOtherUserNotes = Effect.fn('otherUserNotes.warn')(function* (config: NotesOwner) {
  const text = yield* otherUserNotesText(config);
  if (text !== undefined) yield* Console.warn(`WARN ${text}`);
});

/** The text for an agent. A recall answer cuts a long notice, so it starts with the step and names the full text. */
export const otherUserNotesForAgent = (config: NotesOwner) =>
  Effect.map(findOtherUserNotes(config), found =>
    found === undefined
      ? undefined
      : `Tell the user to run \`threadnote doctor\`. Do not change this yourself. ${found.finding}`,
  );

/** The given text, but only for a Context Brief that has no memory. The default is the full text with the steps. */
export const otherUserNotesForBrief = Effect.fn('otherUserNotes.forBrief')(function* (
  config: NotesOwner,
  brief: object,
  text: typeof otherUserNotesText = otherUserNotesText,
) {
  const isEmpty =
    'durableDecisions' in brief &&
    'activeHandoffs' in brief &&
    EffectArray.isArray(brief.durableDecisions) &&
    EffectArray.isArray(brief.activeHandoffs) &&
    brief.durableDecisions.length + brief.activeHandoffs.length === 0;
  return isEmpty ? yield* text(config) : undefined;
});

/**
 * A doctor row while another user has notes. A home that two people share is a valid state, so it is no failure, and no
 * warning when the current user has own notes too.
 */
export const otherUserNotesCheck = (config: NotesOwner) =>
  Effect.map(findOtherUserNotes(config, true), found =>
    found === undefined
      ? []
      : [
          {
            detail: `${found.finding} ${found.steps}`,
            name: 'notes of another user',
            status: found.hasOwnNotes ? ('ok' as const) : ('warn' as const),
          },
        ],
  );
