import {Array as EffectArray, Effect, FileSystem, Path, String as EffectString} from 'effect';
import {makeLocalDirectoryObjectStore} from '@threadnote/threadnote/team_memory_server/object_store';
import type {TeamMemoryWriterRole} from '@threadnote/threadnote/team_memory_server/recovery';
import {gitIn, makeBareShareRemote} from './team-memory-server.js';
import {eventually, makeControlledGit, PROJECT, ROOT, SEED, SHARE, startWriter} from './team-memory-writer.js';

export const SECRET = 'The zanzibar passphrase is kumquat.';
export const NEWER_SECRET = 'The zanzibar passphrase is now persimmon.';
/** Words of both versions; nothing else in a test holds them. */
export const SECRETS = ['zanzibar', 'kumquat', 'persimmon'] as const;
export const REASON = 'TICKET-1';
export const TUNING = {purgeReaderGraceMilliseconds: 0};
export const file = (topic: string) => `durable/projects/${PROJECT}/${topic}.md`;
export const LEAKED = file('leaked-note');
export const LEAKED_URI = `${ROOT}/${LEAKED}`;

type Writer = Effect.Success<ReturnType<typeof startWriter>>;

/** Each purged word that a directory tree holds, with the file that holds it. */
export const leaksIn = (directory: string, words: readonly string[] = SECRETS) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const found: string[] = [];
    for (const entry of yield* fs.readDirectory(directory, {recursive: true})) {
      const full = path.join(directory, entry);
      const info = yield* fs.stat(full).pipe(Effect.option);
      if (info._tag === 'None' || info.value.type !== 'File') continue;
      const bytes = Buffer.from(yield* fs.readFile(full));
      for (const word of words) if (bytes.includes(word)) found.push(`${entry}: ${word}`);
    }
    return found;
  });

/**
 * Each purged word or path that the objects of a repository hold. `all` reads every object, also an unreachable one;
 * `reachable` reads the objects of every ref.
 */
export const gitLeaks = (repository: string, scope: 'all' | 'reachable', relativePath = LEAKED) =>
  Effect.gen(function* () {
    const listed =
      scope === 'all'
        ? yield* gitIn(repository, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)')
        : yield* gitIn(repository, 'rev-list', '--objects', '--no-object-names', '--all');
    const found: string[] = [];
    for (const line of EffectString.split('\n')(listed)) {
      const object = EffectString.split(' ')(line)[0] ?? '';
      const type = yield* gitIn(repository, 'cat-file', '-t', object);
      const text = yield* gitIn(repository, 'cat-file', '-p', object);
      for (const word of type === 'tree' ? [(yield* Path.Path).basename(relativePath)] : [...SECRETS, relativePath])
        if (EffectString.includes(word)(text)) found.push(`${type}: ${word}`);
    }
    return found;
  });

export const setup = Effect.fnUntraced(function* (tuning: Parameters<typeof startWriter>[5] = TUNING) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-purge-'});
  const remote = yield* makeBareShareRemote(root, SHARE, SEED);
  const bucket = path.join(root, 'bucket');
  const objectStore = yield* makeLocalDirectoryObjectStore(bucket);
  const git = yield* makeControlledGit;
  const start = (name = 'writer', otherShares: Parameters<typeof startWriter>[6] = [], bucketStore = objectStore) =>
    startWriter(root, name, remote, bucketStore, git.runner, tuning, otherShares);
  return {bucket, git, objectStore, remote, root, start};
});

export const settled = (writer: Writer) =>
  Effect.map(writer.role.writer.shareStatuses, statuses =>
    EffectArray.every(statuses, status => status.unpushedCommits === 0 && status.state === 'healthy'),
  );

/** Two versions of the memory to purge, with another memory before and after it, all in Git, feed and a snapshot. */
export const writeLeakedNote = (writer: Writer) =>
  Effect.gen(function* () {
    yield* writer.remember('durable', 'before-note', 'The note before the leak.');
    yield* writer.remember('durable', 'leaked-note', SECRET);
    yield* eventually('the first version in Git', settled(writer));
    yield* writer.role.snapshots.publish;
    yield* writer.remember('durable', 'leaked-note', NEWER_SECRET);
    yield* writer.remember('durable', 'after-note', 'The note after the leak.');
    yield* eventually('the second version in Git', settled(writer));
    yield* writer.role.snapshots.publish;
  });

export const finished = (role: TeamMemoryWriterRole, id: string) =>
  Effect.sync(() => {
    const state = role.purges.status(id)?.state;
    return state === 'success' || state === 'partial' || state === 'failed';
  });

export const purge = (writer: Writer, target: string = LEAKED_URI) =>
  Effect.gen(function* () {
    const {id} = yield* writer.role.purges.start({reason: REASON, target});
    yield* eventually(`purge ${id}`, finished(writer.role, id));
    return writer.role.purges.status(id);
  });

/** Makes a bare remote reject every push that is not a fast-forward, as a branch rule does. Returns the hook file. */
export const rejectForcedPushes = (remote: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const hook = `${remote}/hooks/pre-receive`;
    yield* fs.writeFileString(
      hook,
      '#!/bin/sh\nwhile read old new ref; do\n  git merge-base --is-ancestor "$old" "$new" || { echo "GH013: no force push"; exit 1; }\ndone\n',
    );
    yield* fs.chmod(hook, 0o755);
    return hook;
  });
