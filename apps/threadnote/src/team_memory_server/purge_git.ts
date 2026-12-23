import {
  Array as EffectArray,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {
  GIT_LOG_CONFIG,
  GIT_MODE_SUBMODULE,
  GIT_RAW_CHANGES,
  GIT_TEMPORARY_HEADS,
  isAbsentBlob,
  parseRawChanges,
} from '../share/git.js';
import {sharePurgeFileDigest, sharePurgedVersion, type SharePurgedVersion} from '../share/purge_tombstone.js';
import {BLOB_GROUP_BYTES, type Lane, lines, parseGitSha, readGitBlobs, type ShareGitRunner} from './lane.js';

/** The output limit of the purge Git reads, which cover the whole history of a share. */
const MAX_HISTORY_BYTES = 1024 * 1024 * 1024;
/** The output limit of the ref list of a remote: about a million refs. */
const MAX_REFS_BYTES = 64 * 1024 * 1024;
/**
 * The time limit of one read of refs that anyone who pushes to the share can make. Git lists every file of a changed
 * directory before it prints the first one, so a small branch with nested directories could use time and memory
 * without end.
 */
export const PUSHED_READ_TIMEOUT = '10 seconds';

/** The temporary refs of a purge. They never leave the writer clone. */
const PURGE_REFS = 'refs/threadnote/purge/';
const SOURCE_REF = `${PURGE_REFS}source`;
const REWRITTEN_REF = `${PURGE_REFS}rewritten`;
const OTHER_REFS = `${PURGE_REFS}other/`;
/** The import of a proposal commit needs a ref; it exists only during the import (see `proposals.ts`). */
export const PROPOSAL_BUILD_REF = 'refs/threadnote/proposal-build';

/** The start of the names of the two files in the Git directory that map the old commits of a rewrite to the new ones. */
const MARKS_FILE = 'threadnote-purge-marks-';

/** What a purged path becomes in a commit message. */
const PURGED_PATH_TEXT = '[purged]';

/** A Git step of a purge failed. The message is a fixed code: Git output can name the purged path. */
export class PurgeGitError extends Schema.TaggedError<PurgeGitError, {readonly brand: unique symbol}>()(
  'PurgeGitError',
  {message: Schema.String},
) {}

const failed = (code: string) => PurgeGitError.make({message: code});

/** One path that a rewrite removes from history. */
export interface PurgeGitTarget {
  readonly path: string;
  readonly uri: string;
  /**
   * `path` removes every version of the file. `versions` removes only the versions with a digest in `digests`, so a
   * good version that came after the purge stays.
   */
  readonly mode: 'path' | 'versions';
  readonly digests: ReadonlySet<string>;
  /**
   * In `versions` mode, the remote head that an earlier fallback deletion was committed on: the messages of that
   * commit and the ones before it lose the path too. Later messages may name a new memory at the same path.
   */
  readonly onto?: string;
}

/** One change of a path in history: the blob that the commit put there, `undefined` for a delete or a submodule. */
export interface PurgeHistoryChange {
  readonly commit: string;
  readonly path: string;
  readonly blob: string | undefined;
}

interface PurgeCommit {
  readonly commit: string;
  readonly tree: string;
  readonly parents: readonly string[];
}

/** The purged versions that the history or another fetched ref held: their blobs, and the versions by target path. */
export interface PurgeHeldVersions {
  /** The history of the share branch has one that is too large to read. */
  readonly tooLarge: boolean;
  /** Another ref could not be read, so a version that only that ref holds is missing. */
  readonly refsUnread: boolean;
  readonly blobs: readonly string[];
  readonly versions: ReadonlyMap<string, readonly SharePurgedVersion[]>;
}

export interface PurgeRewrite {
  /** The new tip; the old one when no commit had to change. */
  readonly tip: string;
  readonly rewritten: boolean;
}

/**
 * The class of a purge push. `lease`: the remote head moved, so the purge fetches and rewrites again. `rule`: the
 * remote refuses a forced push by a rule, so the purge falls back to a normal deletion. `refused`: the remote refuses
 * the ref for another reason, such as an internal error or a setting that forbids deletions. `unavailable`: the remote
 * could not be reached or did not accept the credential. For the share branch, the purge waits after the last two and
 * tries again.
 */
export type PurgePushOutcome = 'lease' | 'ok' | 'refused' | 'rule' | 'unavailable';

const RULE_REJECTION =
  /hook declined|protected branch|repository rule|non-fast-forward|GH006|GH013|not allowed to force-push|cannot force-push/iu;

/**
 * Classifies `git push --porcelain` output. Only the status line of the ref decides, so a message of a remote hook
 * cannot change the class. `[rejected]` is the local lease check or the fast-forward check: the remote head is not the
 * expected one. `[remote rejected]` with a rule is final until an operator changes the rule. Another remote rejection
 * of the ref, such as a lost ref update race, also means that the head moved.
 */
export function classifyPurgePush(result: {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}): PurgePushOutcome {
  if (result.exitCode === 0) return 'ok';
  const status = EffectArray.findFirst(EffectString.split('\n')(result.stdout), line =>
    EffectString.startsWith('!')(line),
  );
  if (status._tag === 'None') return 'unavailable';
  if (/\[rejected\]/u.test(status.value)) return 'lease';
  if (!/\[remote rejected\]/u.test(status.value)) return 'unavailable';
  if (RULE_REJECTION.test(status.value)) return 'rule';
  return /cannot lock ref|failed to update ref|incorrect old value|reference already exists|stale info/iu.test(
    status.value,
  )
    ? 'lease'
    : 'refused';
}

const encoder = new TextEncoder();
const CHARACTERS_PER_CALL = 8192;
/** The memory ID line of a memory document; the character set holds no regular expression operator. */
const MEMORY_ID = /^memory_id: ([A-Za-z0-9_-]+)$/mu;

/** Bytes as text with one character per byte, so a path or a message is replaced byte for byte. */
const bytesToText = (bytes: Uint8Array) => {
  let result = '';
  for (let offset = 0; offset < bytes.length; offset += CHARACTERS_PER_CALL)
    result += String.fromCharCode(...bytes.subarray(offset, offset + CHARACTERS_PER_CALL));
  return result;
};
const textToBytes = (text: string) =>
  Uint8Array.from(text, character => Option.getOrElse(EffectString.charCodeAt(0)(character), () => 0));
/** Text as the one-character-per-byte form of its UTF-8 bytes. */
const utf8Text = (text: string) => bytesToText(encoder.encode(text));

const ESCAPED: Readonly<Record<string, string>> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
};

/** The path of a fast-export line, one character per byte: plain, or C-quoted with octal escapes. */
function unquotePath(text: string): string {
  if (!EffectString.startsWith('"')(text)) return text;
  let path = '';
  for (const match of EffectString.matchAll(/\\([0-3][0-7]{2})|\\(.)|([^\\]+)/gsu)(EffectString.slice(1, -1)(text)))
    path +=
      match[1] !== undefined
        ? String.fromCharCode(Number.parseInt(match[1], 8))
        : match[2] !== undefined
          ? (ESCAPED[match[2]] ?? match[2])
          : (match[3] ?? '');
  return path;
}

/** The forms of a path that a commit message can hold: as it is, and as a URI holds it. */
const messageForms = (relativePath: string) =>
  EffectArray.dedupe([
    relativePath,
    EffectArray.join(EffectArray.map(EffectString.split('/')(relativePath), encodeURIComponent), '/'),
  ]);

/**
 * Filters a `git fast-export --no-data --show-original-ids` stream: `dropModify` removes a file change of a commit,
 * and `editMessage` changes a commit message. Paths and messages have one character per byte. The deletions of a commit
 * come first: Git writes `M a/b` before `D a` when the file `a` became a directory, and an import in that order loses
 * the new files. Everything else stays byte for byte.
 */
export function filterFastExport(
  stream: Uint8Array,
  dropModify: (path: string, blob: string) => boolean,
  editMessage: (commit: string | undefined, message: string) => string,
): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let commit: string | undefined;
  /** Outside a commit, in a commit before its message, or after it. */
  let state: 'changes' | 'header' | 'outside' = 'outside';
  let offset = 0;
  /** The file changes of the commit that wait for its deletions. */
  let modified: Uint8Array[] = [];
  while (offset < stream.length) {
    const newline = stream.indexOf(0x0a, offset);
    const end = newline < 0 ? stream.length : newline + 1;
    const whole = stream.subarray(offset, end);
    const line = bytesToText(newline < 0 ? whole : whole.subarray(0, -1));
    offset = end;
    const data = /^data (\d+)$/u.exec(line);
    if (data !== null) {
      const content = stream.subarray(end, end + Number(data[1]));
      offset = end + content.length;
      if (state === 'header') {
        const edited = textToBytes(editMessage(commit, bytesToText(content)));
        chunks.push(encoder.encode(`data ${edited.length}\n`), edited);
        state = 'changes';
      } else chunks.push(whole, content);
      continue;
    }
    if (EffectString.startsWith('commit ')(line)) {
      state = 'header';
      commit = undefined;
    } else if (/^(?:reset|tag|blob)\b/u.test(line)) state = 'outside';
    else if (EffectString.startsWith('original-oid ')(line)) commit = EffectString.slice('original-oid '.length)(line);
    const modify = state === 'changes' ? /^M \d+ ([0-9a-f]+) (.+)$/su.exec(line) : null;
    if (modify?.[1] !== undefined && modify[2] !== undefined && dropModify(unquotePath(modify[2]), modify[1])) continue;
    if (modify !== null) modified.push(whole);
    else {
      if (state !== 'changes' || !EffectString.startsWith('D ')(line)) {
        chunks.push(...modified);
        modified = [];
      }
      chunks.push(whole);
    }
  }
  chunks.push(...modified);
  const filtered = new Uint8Array(EffectArray.reduce(chunks, 0, (total, chunk) => total + chunk.length));
  let position = 0;
  for (const chunk of chunks) {
    filtered.set(chunk, position);
    position += chunk.length;
  }
  return filtered;
}

/**
 * The Git steps of a purge in one share clone: it reads the versions of a path from history, rewrites the history
 * without them, pushes, and removes the old objects. No step moves HEAD or the worktree except `moveHead`, and no
 * step but the pushes and the fetch uses the network. A failure never carries Git output.
 */
export const makePurgeGit = Effect.fnUntraced(function* (git: ShareGitRunner) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const run = (worktree: string, args: readonly string[], code: string) =>
    git.run(worktree, args).pipe(
      Effect.mapError(() => failed(code)),
      Effect.filterOrFail(
        result => result.exitCode === 0,
        () => failed(code),
      ),
    );
  const runBytes = (worktree: string, args: readonly string[], code: string, input?: string | Uint8Array) =>
    git.runBytes === undefined
      ? Effect.fail(failed(code))
      : git
          .runBytes(worktree, args, input, {maxOutputBytes: MAX_HISTORY_BYTES})
          .pipe(Effect.mapBoth({onFailure: () => failed(code), onSuccess: result => result.stdout}));

  /** The text of a Git list, which can be long: anyone who pushes to the share can add refs and files. */
  const list = (worktree: string, args: readonly string[], code: string) =>
    Effect.map(runBytes(worktree, args, code), bytes => new TextDecoder().decode(bytes));

  const resolve = (worktree: string, revision: string) =>
    git.run(worktree, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`]).pipe(
      Effect.map(parseGitSha),
      Effect.orElseSucceed(() => undefined),
    );

  /**
   * The file changes of the commits that `revisions` select. For a merge commit, `-m` gives the changes against each
   * parent, and `-c` only the files that differ from every parent, so what the merge brought in does not count.
   */
  const changes = (
    worktree: string,
    revisions: readonly string[],
    paths: readonly string[] = [],
    merges: '-c' | '-m' = '-m',
  ) =>
    Effect.map(
      runBytes(
        worktree,
        [
          ...GIT_LOG_CONFIG,
          'log',
          '--full-history',
          '--topo-order',
          merges,
          ...GIT_RAW_CHANGES,
          // No path and no list of changes has two NUL characters in a row.
          '--format=%x00%x00%x01%H',
          ...revisions,
          '--',
          ...paths,
        ],
        'git-history-unreadable',
      ),
      bytes => {
        const found: PurgeHistoryChange[] = [];
        for (const section of EffectString.split('\0\0\x01')(new TextDecoder().decode(bytes))) {
          const commit = /^[0-9a-f]{40,64}/u.exec(section)?.[0];
          if (commit === undefined) continue;
          for (const {blob, mode, path: file} of parseRawChanges(section))
            found.push({
              // A submodule names a commit and has no content here.
              blob: mode === GIT_MODE_SUBMODULE || isAbsentBlob(blob) ? undefined : blob,
              commit,
              path: file,
            });
        }
        return found;
      },
    );

  /** What `map` makes of each blob, without the contents. A blob that is too large to read is not in the result. */
  const mapBlobs = <A>(worktree: string, blobs: readonly string[], map: (content: Uint8Array, blob: string) => A) =>
    Effect.suspend(() => {
      const mapped = new Map<string, A>();
      return readGitBlobs(git, worktree, blobs, (blob, content) =>
        Effect.sync(() => {
          if (content !== undefined) mapped.set(blob, map(content, blob));
        }),
      ).pipe(
        Effect.mapError(() => failed('git-blob-unreadable')),
        Effect.as(mapped),
      );
    });

  /**
   * Reads the history of `revisions`, of which the first one is the history of the share itself. When another ref stops
   * that or takes too long, it reads only the first one: anyone can open a pull request, and `removeOldObjects` reports
   * such a ref. `refsUnread` is then true.
   */
  const withOwnAlone = <A, E, R>(
    revisions: readonly string[],
    read: (revisions: readonly string[]) => Effect.Effect<A, E, R>,
  ) =>
    read(revisions).pipe(
      Effect.timeout(PUSHED_READ_TIMEOUT),
      Effect.map(value => ({refsUnread: false, value})),
      Effect.catch(() => Effect.map(read(revisions.slice(0, 1)), value => ({refsUnread: true, value}))),
    );

  const commitsOf = (worktree: string, revision: string) =>
    Effect.map(
      runBytes(
        worktree,
        ['-c', 'log.showSignature=false', 'log', '--topo-order', '--reverse', '--format=%H %T %P', revision],
        'git-history-unreadable',
      ),
      bytes =>
        EffectArray.map(lines(new TextDecoder().decode(bytes)), (line): PurgeCommit => {
          const [commit = '', tree = '', ...parents] = EffectString.split(' ')(line);
          // The line of a root commit ends with the space before its missing parents.
          return {commit, parents: EffectArray.filter(parents, Boolean), tree};
        }),
    );

  /** The files of `directory` in `commit`. */
  const files = (worktree: string, commit: string, directory: string) =>
    Effect.map(
      list(worktree, ['ls-tree', '-r', '-z', '--name-only', commit, '--', directory], 'git-tree-unreadable'),
      listed => EffectArray.filter(EffectString.split('\0')(listed), file => file !== ''),
    );

  /**
   * The versions of one path in the history of `revisions`, with the blobs that hold them. A blob that is too large to
   * read has no version: no purge can know its digest.
   */
  const versionsOf = (worktree: string, revisions: readonly string[], file: {path: string; uri: string}) =>
    Effect.gen(function* () {
      const found = yield* changes(worktree, revisions, [file.path]);
      const ids = EffectArray.dedupe(
        EffectArray.flatMap(found, change => (change.blob === undefined ? [] : [change.blob])),
      );
      const versions = yield* mapBlobs(worktree, ids, (content): SharePurgedVersion =>
        // A content over the group size is no memory document that a client can send, so it needs no content hash.
        content.length > BLOB_GROUP_BYTES
          ? {fileDigest: sharePurgeFileDigest(content)}
          : sharePurgedVersion(file.uri, content),
      );
      const blobs = new Map(EffectArray.map(ids, id => [id, versions.get(id)] as const));
      return {blobs, changes: found};
    });

  /**
   * The other paths of `directory` that the memory had in the history of `revisions`: the files that ever held one of
   * the memory IDs of `blobs`. A purge removes one path, so the operator must know the other ones.
   */
  const otherPathsOf = (
    worktree: string,
    revisions: readonly string[],
    file: string,
    blobs: readonly string[],
    directory: string,
  ) =>
    Effect.gen(function* () {
      const found = yield* mapBlobs(
        worktree,
        blobs,
        // The ID is in the first lines of the document.
        content => MEMORY_ID.exec(new TextDecoder().decode(content.subarray(0, BLOB_GROUP_BYTES)))?.[1],
      );
      const ids = new Set(EffectArray.filter([...found.values()], Predicate.isNotUndefined));
      const paths = new Set<string>();
      for (const id of ids) {
        const listed = yield* runBytes(
          worktree,
          [
            'log',
            '-m',
            '--no-renames',
            '--no-ext-diff',
            '--name-only',
            '-z',
            '--format=',
            '--pickaxe-regex',
            `-S^memory_id: ${id}$`,
            ...revisions,
            '--',
            directory,
          ],
          'git-history-unreadable',
        );
        for (const path of EffectString.split('\0')(new TextDecoder().decode(listed)))
          if (path !== '' && path !== file) paths.add(path);
      }
      return [...paths];
    });

  /** The commits of `tip` whose message names the path. */
  const naming = (worktree: string, tip: string, relativePath: string) =>
    Effect.map(
      run(
        worktree,
        [
          'log',
          '--format=%H',
          // The messages as their bytes are, because the rewrite changes bytes: a commit can name any encoding.
          '--encoding=none',
          '--fixed-strings',
          ...EffectArray.map(messageForms(relativePath), form => `--grep=${form}`),
          tip,
        ],
        'git-history-unreadable',
      ),
      result => lines(result.stdout),
    );

  const ancestors = (worktree: string, revision: string) =>
    Effect.map(
      runBytes(worktree, ['rev-list', revision], 'git-history-unreadable'),
      bytes => new Set(lines(new TextDecoder().decode(bytes))),
    );

  const purgedOf = (target: PurgeGitTarget, blobs: ReadonlyMap<string, SharePurgedVersion | undefined>) =>
    EffectArray.filter(
      [...blobs],
      ([, version]) => target.mode === 'path' || (version !== undefined && target.digests.has(version.fileDigest)),
    );

  /** What a rewrite of `base` removes: the blobs of each target path, and the commits whose message changes. */
  const plan = (worktree: string, base: string, targets: readonly PurgeGitTarget[]) =>
    Effect.gen(function* () {
      const dropped = new Map<string, ReadonlySet<string>>();
      const direct = new Set<string>();
      const messages = new Map<string, string[]>();
      for (const target of targets) {
        const history = yield* versionsOf(worktree, [base], target);
        const purged = new Set(EffectArray.map(purgedOf(target, history.blobs), ([blob]) => blob));
        dropped.set(target.path, purged);
        const holding = new Set(
          EffectArray.flatMap(history.changes, change =>
            change.blob !== undefined && purged.has(change.blob) ? [change.commit] : [],
          ),
        );
        for (const commit of holding) direct.add(commit);
        const named = yield* naming(worktree, base, target.path);
        // A later message may name a new memory at the same path; only the messages of the purged time change.
        const old =
          target.mode === 'path' || target.onto === undefined || (yield* resolve(worktree, target.onto)) === undefined
            ? undefined
            : yield* ancestors(worktree, target.onto);
        for (const commit of named) {
          if (target.mode === 'versions' && !holding.has(commit) && old?.has(commit) !== true) continue;
          direct.add(commit);
          messages.set(commit, [...(messages.get(commit) ?? []), ...messageForms(target.path)]);
        }
      }
      return {direct, dropped, messages};
    });

  const removeRefs = (worktree: string, refs: readonly string[]) =>
    refs.length === 0
      ? Effect.void
      : git
          .run(
            worktree,
            ['update-ref', '--no-deref', '--stdin'],
            EffectArray.join(
              EffectArray.map(refs, ref => `delete ${ref}\n`),
              '',
            ),
          )
          .pipe(
            Effect.mapError(() => failed('git-refs-unreadable')),
            Effect.filterOrFail(
              result => result.exitCode === 0,
              () => failed('git-refs-unreadable'),
            ),
          );

  const deleteRefs = (worktree: string) =>
    Effect.flatMap(list(worktree, ['for-each-ref', '--format=%(refname)', PURGE_REFS], 'git-refs-unreadable'), listed =>
      removeRefs(worktree, lines(listed)),
    );

  /** A commit and every ref that `fetch` read, as revisions. */
  const withFetchedRefs = (revision: string) => [revision, '--remotes=origin', `--glob=${PURGE_REFS}*`];

  /** The purged versions that `base` or any readable fetched ref holds, such as a draft in a pull request. */
  const heldVersions = (worktree: string, base: string, targets: readonly PurgeGitTarget[]) =>
    Effect.gen(function* () {
      const blobs: string[] = [];
      let tooLarge = false;
      let refsUnread = false;
      const versions = new Map<string, readonly SharePurgedVersion[]>();
      for (const target of targets) {
        const {value: history, ...read} = yield* withOwnAlone(withFetchedRefs(base), revisions =>
          versionsOf(worktree, revisions, target),
        );
        refsUnread ||= read.refsUnread;
        const held = purgedOf(target, history.blobs);
        for (const [blob] of held) blobs.push(blob);
        const unread = new Set(EffectArray.flatMap(held, ([blob, version]) => (version === undefined ? [blob] : [])));
        if (unread.size > 0)
          for (const {blob} of yield* changes(worktree, [base], [target.path]))
            tooLarge ||= blob !== undefined && unread.has(blob);
        versions.set(
          target.path,
          EffectArray.flatMap(held, ([, version]) => (version === undefined ? [] : [version])),
        );
      }
      return {blobs, refsUnread, tooLarge, versions} satisfies PurgeHeldVersions;
    });

  /** The new commit of each old one, from the mark files of the export and the import. */
  const renamedCommits = (exported: string, imported: string) =>
    Effect.gen(function* () {
      const marks = (file: string) =>
        Effect.map(fs.readFileString(file), text =>
          EffectArray.map(lines(text), line => EffectString.split(' ')(line)),
        );
      const created = new Map(EffectArray.map(yield* marks(imported), ([mark = '', commit = '']) => [mark, commit]));
      const renamed = new Map<string, string>();
      for (const [mark = '', commit = ''] of yield* marks(exported)) {
        const replacement = created.get(mark);
        if (replacement !== undefined) renamed.set(commit, replacement);
      }
      return renamed;
    }).pipe(Effect.mapError(() => failed('git-rewrite-unproved')));

  /**
   * Rewrites the history of `base` without the purged versions and without the purged paths in messages. Only the
   * commits that hold or name them, and their descendants, get new IDs; each keeps its author, its committer, its
   * dates, its parents and its other files, and a commit that has no change left stays as an empty commit. The old
   * commits stay in the clone until `removeOldObjects`. The result is checked before it is returned.
   */
  const rewrite = (worktree: string, base: string, targets: readonly PurgeGitTarget[]) =>
    Effect.gen(function* () {
      const {direct, dropped, messages} = yield* plan(worktree, base, targets);
      if (direct.size === 0) return {rewritten: false, tip: base} satisfies PurgeRewrite;
      const graph = yield* commitsOf(worktree, base);
      const directory = yield* gitDirectory(worktree);
      const exportedMarks = path.join(directory, `${MARKS_FILE}exported`);
      const importedMarks = path.join(directory, `${MARKS_FILE}imported`);
      const affected = new Set<string>();
      const kept = new Set<string>();
      for (const {commit, parents} of graph)
        if (direct.has(commit) || EffectArray.some(parents, parent => affected.has(parent))) {
          affected.add(commit);
          for (const parent of parents) if (!affected.has(parent)) kept.add(parent);
        }
      // The fetched tag refs stay: `removeOldObjects` checks them after the push.
      yield* run(worktree, ['update-ref', '-d', REWRITTEN_REF], 'git-rewrite-failed');
      yield* run(worktree, ['update-ref', SOURCE_REF, base], 'git-rewrite-failed');
      const exported = yield* runBytes(
        worktree,
        [
          'fast-export',
          '--no-data',
          '--reencode=no',
          '--show-original-ids',
          `--export-marks=${exportedMarks}`,
          '--reference-excluded-parents',
          '--refspec',
          `${SOURCE_REF}:${REWRITTEN_REF}`,
          '--stdin',
        ],
        'git-rewrite-failed',
        `${EffectArray.join([SOURCE_REF, ...EffectArray.map([...kept], commit => `^${commit}`)], '\n')}\n`,
      );
      // Also a submodule at the path, which has no blob.
      const whole = new Set(
        EffectArray.flatMap(targets, target => (target.mode === 'path' ? [utf8Text(target.path)] : [])),
      );
      const byPath = new Map(EffectArray.map([...dropped], ([file, blobs]) => [utf8Text(file), blobs] as const));
      const filtered = filterFastExport(
        exported,
        (file, blob) => whole.has(file) || byPath.get(file)?.has(blob) === true,
        (commit, message) =>
          EffectArray.reduce(commit === undefined ? [] : (messages.get(commit) ?? []), message, (text, form) =>
            EffectString.replaceAll(utf8Text(form), PURGED_PATH_TEXT)(text),
          ),
      );
      yield* runBytes(
        worktree,
        ['fast-import', '--quiet', '--force', '--date-format=raw-permissive', `--export-marks=${importedMarks}`],
        'git-rewrite-failed',
        filtered,
      );
      const tip = yield* resolve(worktree, REWRITTEN_REF);
      if (tip === undefined) return yield* failed('git-rewrite-failed');
      const renamed = yield* renamedCommits(exportedMarks, importedMarks);
      yield* check(worktree, graph, base, tip, targets, dropped, renamed);
      return {rewritten: true, tip} satisfies PurgeRewrite;
    }).pipe(Effect.ensuring(removeImportFiles(worktree)));

  /**
   * Proves a rewrite commit by commit: each commit of `base` has a new commit with the new commits of its parents and
   * with the same files, except that a purged version is gone; and nothing to remove is left. Two old commits can have
   * one new commit, for example when they differed only in what the rewrite removes.
   */
  const check = (
    worktree: string,
    old: readonly PurgeCommit[],
    base: string,
    tip: string,
    targets: readonly PurgeGitTarget[],
    dropped: ReadonlyMap<string, ReadonlySet<string>>,
    renamed: ReadonlyMap<string, string>,
  ) =>
    Effect.gen(function* () {
      const now = new Map(EffectArray.map(yield* commitsOf(worktree, tip), commit => [commit.commit, commit] as const));
      const newOf = (commit: string) => renamed.get(commit) ?? commit;
      const unproved = failed('git-rewrite-unproved');
      if (newOf(base) !== tip) return yield* unproved;
      const trees = new Set<string>();
      for (const {commit, parents, tree} of old) {
        const rewritten = now.get(newOf(commit));
        if (rewritten === undefined) return yield* unproved;
        const expected = EffectArray.dedupe(EffectArray.map(parents, newOf));
        if (EffectArray.join(expected, ' ') !== EffectArray.join(EffectArray.dedupe(rewritten.parents), ' '))
          return yield* unproved;
        if (tree !== rewritten.tree) trees.add(`${tree} ${rewritten.tree}`);
      }
      const modes = new Map(EffectArray.map(targets, target => [target.path, target.mode] as const));
      const compared =
        trees.size === 0
          ? ''
          : new TextDecoder().decode(
              yield* runBytes(
                worktree,
                ['diff-tree', '-r', '--raw', '--no-renames', '--no-abbrev', '-z', '--stdin'],
                'git-rewrite-unproved',
                `${EffectArray.join([...trees], '\n')}\n`,
              ),
            );
      for (const {blob, oldBlob, path: file} of parseRawChanges(compared))
        if (modes.get(file) === 'path' ? !isAbsentBlob(blob) : dropped.get(file)?.has(oldBlob) !== true)
          return yield* unproved;
      if ((yield* plan(worktree, tip, targets)).direct.size > 0) return yield* unproved;
    });

  const gitDirectory = (worktree: string) =>
    Effect.map(run(worktree, ['rev-parse', '--absolute-git-dir'], 'git-directory-unknown'), result =>
      EffectString.trim(result.stdout),
    );

  /** A failed `fast-import` leaves a report that names paths, and a rewrite leaves its mark files. */
  const removeImportFiles = (worktree: string) =>
    Effect.gen(function* () {
      const directory = yield* gitDirectory(worktree);
      for (const entry of yield* fs.readDirectory(directory))
        if (EffectString.startsWith('fast_import_crash_')(entry) || EffectString.startsWith(MARKS_FILE)(entry))
          yield* fs.remove(path.join(directory, entry), {force: true});
    }).pipe(Effect.ignore);

  /** The files of a NUL-separated Git list. */
  const filesOf = (worktree: string, args: readonly string[]) =>
    Effect.map(list(worktree, args, 'git-reset-failed'), listed =>
      EffectArray.filter(EffectString.split('\0')(listed), file => file !== ''),
    );

  /**
   * Moves the branch, the index and the worktree to `commit`. Uncommitted files that the move does not touch stay. One
   * that is in the way goes back to HEAD for the move. Before that, `save` decides about its content: `purged` is
   * dropped, `saved` has a durable copy by now, and `returns` goes back into the worktree after the move. A failed move
   * puts everything but a purged content back.
   */
  const moveHead = (
    lane: Lane,
    commit: string,
    save: (file: string, content: Uint8Array) => Effect.Effect<'purged' | 'returns' | 'saved', unknown>,
  ) =>
    Effect.gen(function* () {
      const {worktree} = lane;
      const keep = ['reset', '--quiet', '--keep', commit];
      const moved = yield* git.run(worktree, keep).pipe(
        Effect.map(result => result.exitCode === 0),
        Effect.orElseSucceed(() => false),
      );
      if (moved) return;
      const changed = new Set(yield* filesOf(worktree, ['diff', '--no-renames', '--name-only', '-z', 'HEAD', commit]));
      const tracked = yield* filesOf(worktree, ['diff', '--no-renames', '--name-only', '-z', 'HEAD']);
      const untracked = yield* filesOf(worktree, ['ls-files', '--others', '-z']);
      const inTheWay = EffectArray.filter(EffectArray.dedupe([...tracked, ...untracked]), file => changed.has(file));
      const kept: {readonly content: Uint8Array; readonly file: string; readonly returns: boolean}[] = [];
      for (const file of inTheWay) {
        const content = yield* fs.readFile(path.join(worktree, file)).pipe(Effect.option);
        if (Option.isNone(content)) continue;
        const saved = yield* save(file, content.value);
        if (saved !== 'purged') kept.push({content: content.value, file, returns: saved === 'returns'});
      }
      yield* Effect.gen(function* () {
        for (const file of inTheWay) {
          yield* run(worktree, ['reset', '--quiet', 'HEAD', '--', file], 'git-reset-failed');
          const inHead = yield* git.run(worktree, ['cat-file', '-e', `HEAD:${file}`]);
          if (inHead.exitCode === 0) yield* run(worktree, ['checkout', 'HEAD', '--', file], 'git-reset-failed');
          else yield* fs.remove(path.join(worktree, file), {force: true});
        }
        yield* run(worktree, keep, 'git-reset-failed');
      }).pipe(
        Effect.onError(() =>
          Effect.forEach(kept, ({content, file}) => Effect.ignore(fs.writeFile(path.join(worktree, file), content)), {
            discard: true,
          }),
        ),
      );
      for (const {content, file, returns} of kept) if (returns) yield* fs.writeFile(path.join(worktree, file), content);
    }).pipe(Effect.mapError(() => failed('git-reset-failed')));

  const onNetwork = <A, E, R>(lane: Lane, effect: Effect.Effect<A, E, R>) =>
    Semaphore.withPermits(lane.network, 1)(effect);

  /**
   * Fetches every branch, every tag and every other ref that the remote shows, such as the pull requests of a Git host,
   * and returns the head of the share branch. The other refs are only read, to find the ones that still hold a purged
   * version. `unproved` counts the refs that the remote shows but does not serve, and is 1 when the remote shows more
   * refs than the writer can read: nobody can tell what they hold. A failure is always `git-remote-unavailable`.
   */
  const fetch = (lane: Lane, branch: string) =>
    Effect.gen(function* () {
      const {worktree} = lane;
      const remote = (args: readonly string[]) => onNetwork(lane, run(worktree, args, 'git-remote-unavailable'));
      yield* remote([
        'fetch',
        '--quiet',
        '--prune',
        '--no-tags',
        'origin',
        '+refs/heads/*:refs/remotes/origin/*',
        // `origin/HEAD` is a link to the default branch, so a branch with this name is read as one of the other refs.
        '^refs/heads/HEAD',
        `+refs/tags/*:${PURGE_REFS}tags/*`,
      ]);
      const listed = yield* onNetwork(
        lane,
        git.runBytes === undefined
          ? Effect.fail('git-bytes-unavailable' as const)
          : git.runBytes(worktree, ['ls-remote', '--refs', 'origin'], undefined, {maxOutputBytes: MAX_REFS_BYTES}),
      ).pipe(
        Effect.map(result => new TextDecoder().decode(result.stdout)),
        Effect.catchIf(Predicate.isTagged('CommandOutputLimitExceeded'), () => Effect.void),
        Effect.mapError(() => failed('git-remote-unavailable')),
      );
      /** The other refs by their first name part, so a host with many pull requests needs one fetch. */
      const others = new Map<string, {count: number; readonly refspec: string}>();
      for (const line of lines(listed ?? '')) {
        const name = /^[0-9a-f]{40,64}\trefs\/(.+)$/u.exec(line)?.[1];
        if (name === undefined || (name !== 'heads/HEAD' && /^(?:heads|tags)\//u.test(name))) continue;
        const [group = '', ...rest] = EffectString.split('/')(name);
        const pattern = rest.length === 0 || group === 'heads' ? name : `${group}/*`;
        const known = others.get(pattern);
        if (known === undefined) others.set(pattern, {count: 1, refspec: `+refs/${pattern}:${OTHER_REFS}${pattern}`});
        else known.count += 1;
      }
      let unproved = listed === undefined ? 1 : 0;
      for (const {count, refspec} of others.values()) {
        const fetched = yield* onNetwork(
          lane,
          git.run(worktree, ['fetch', '--quiet', '--no-tags', 'origin', refspec]),
        ).pipe(
          Effect.map(result => result.exitCode === 0),
          Effect.orElseSucceed(() => false),
        );
        if (!fetched) unproved += count;
      }
      const head = yield* resolve(worktree, `refs/remotes/origin/${branch}`);
      return head === undefined ? yield* failed('git-remote-unavailable') : {head, unproved};
    });

  const classified = <E>(push: Effect.Effect<Parameters<typeof classifyPurgePush>[0], E>) =>
    push.pipe(
      Effect.map(classifyPurgePush),
      Effect.orElseSucceed((): PurgePushOutcome => 'unavailable'),
    );

  /**
   * Moves a branch of the remote to `tip`, or deletes it without a `tip`, only while its head is still `expected`; an
   * `expected` of `undefined` says that the branch must not exist. The lease names the branch and the commit, so a
   * commit that reached the remote meanwhile is never lost, and no other ref changes. The caller holds `Lane.network`.
   */
  const pushWithLease = (worktree: string, branch: string, tip: string | undefined, expected: string | undefined) =>
    git.run(worktree, [
      'push',
      '--porcelain',
      `--force-with-lease=refs/heads/${branch}:${expected ?? ''}`,
      'origin',
      `${tip ?? ''}:refs/heads/${branch}`,
    ]);

  /** Replaces the share branch of the remote with `tip`, only while the remote head is still `expected`. */
  const pushRewritten = (lane: Lane, branch: string, tip: string, expected: string) =>
    classified(onNetwork(lane, pushWithLease(lane.worktree, branch, tip, expected)));

  /** Pushes `tip` as a fast-forward. */
  const pushForward = (lane: Lane, branch: string, tip: string) =>
    classified(
      onNetwork(lane, git.run(lane.worktree, ['push', '--porcelain', 'origin', `${tip}:refs/heads/${branch}`])),
    );

  /**
   * The last Git step of a purge, after a fetch: says what the remote still holds, then removes every local way to the
   * old history (every ref but the share branch, the reflogs and the temporary heads) and the unreachable objects.
   * `otherRefs`: another ref holds one of `blobs`, or a version of a purged path that the share branch does not have.
   * Nobody can tell that such a version is a new memory, so it counts, and so does a ref that cannot be read: anyone
   * who pushes to the remote can add one, and it must not hold the share. `returned`: the share branch has one of `blobs`
   * at a purged path again. `copies` counts the `blobs` that stay, because another file of the share branch has the
   * same bytes. All come from the refs and the objects, so a purge that resumes after a restart gets the same answer.
   */
  const removeOldObjects = (
    lane: Lane,
    branch: string,
    isPurgedPath: (file: string) => boolean,
    blobs: readonly string[],
  ) =>
    Effect.gen(function* () {
      const worktree = lane.worktree;
      yield* Effect.forEach([SOURCE_REF, REWRITTEN_REF, PROPOSAL_BUILD_REF], ref =>
        git.run(worktree, ['update-ref', '-d', ref]),
      ).pipe(Effect.mapError(() => failed('git-refs-unreadable')));
      const own = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
      const others = ['--all', ...EffectArray.map(own, ref => `^${ref}`)];
      const versions = (revisions: readonly string[]) =>
        Effect.map(changes(worktree, revisions), found =>
          EffectArray.flatMap(found, change =>
            change.blob !== undefined && isPurgedPath(change.path) ? [change.blob] : [],
          ),
        );
      const onBranch = new Set(yield* versions(own));
      const otherRefs = yield* Effect.gen(function* () {
        const objects = new Set(
          EffectArray.map(
            lines(yield* list(worktree, ['rev-list', '--objects', ...others], 'git-history-unreadable')),
            line => EffectString.split(' ')(line)[0],
          ),
        );
        return (
          EffectArray.some(blobs, blob => objects.has(blob)) ||
          EffectArray.some(yield* versions(others), blob => !onBranch.has(blob))
        );
      }).pipe(
        Effect.timeout(PUSHED_READ_TIMEOUT),
        Effect.orElseSucceed(() => true),
      );
      const returned = EffectArray.some(blobs, blob => onBranch.has(blob));
      const keep = new Set([...own, 'refs/remotes/origin/HEAD']);
      const refs = lines(yield* list(worktree, ['for-each-ref', '--format=%(refname)'], 'git-refs-unreadable'));
      yield* removeRefs(
        worktree,
        EffectArray.filter(refs, ref => !keep.has(ref)),
      );
      const directory = yield* gitDirectory(worktree);
      for (const head of GIT_TEMPORARY_HEADS)
        yield* fs
          .remove(path.join(directory, head), {force: true})
          .pipe(Effect.mapError(() => failed('git-prune-failed')));
      yield* removeImportFiles(worktree);
      yield* run(
        worktree,
        ['reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all'],
        'git-prune-failed',
      );
      yield* run(worktree, ['gc', '--quiet', '--prune=now'], 'git-prune-failed');
      const present =
        blobs.length === 0
          ? new Uint8Array()
          : yield* runBytes(
              worktree,
              ['cat-file', '--batch-check'],
              'git-prune-failed',
              `${EffectArray.join(blobs, '\n')}\n`,
            );
      const copies = EffectArray.filter(
        lines(new TextDecoder().decode(present)),
        line => !EffectString.endsWith(' missing')(line),
      ).length;
      return {copies, otherRefs, returned};
    });

  return {
    ancestors,
    changes,
    deleteRefs,
    fetch,
    files,
    heldVersions,
    mapBlobs,
    moveHead,
    otherPathsOf,
    pushForward,
    pushRewritten,
    pushWithLease,
    removeOldObjects,
    resolve,
    rewrite,
    run,
    versionsOf,
    withFetchedRefs,
    withOwnAlone,
  };
});

export type PurgeGit = Effect.Success<ReturnType<typeof makePurgeGit>>;
