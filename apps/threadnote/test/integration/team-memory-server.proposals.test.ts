import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Order,
  Predicate,
  String as EffectString,
  Struct,
} from 'effect';
import {describe, expect} from 'vitest';
import {createMemoryCodeCitation} from '@threadnote/memory/code/citation';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {PURGE_PREFIX} from '@threadnote/threadnote/team_memory_server/purge';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {CITED_FILE, citingMemory, makeCitedRepository} from '../helpers/team-memory-code-links.js';
import {gitIn, gitResult} from '../helpers/team-memory-server.js';
import {eventually, noAnswer, PROJECT, ROOT, SHARE} from '../helpers/team-memory-writer.js';
import {
  file,
  finished,
  gitLeaks,
  laptopClone,
  laptopNote,
  laptopWrites,
  LEAKED,
  LEAKED_URI,
  leaksIn,
  purge,
  REASON,
  refreshed,
  SECRET,
  settled,
  setup,
  type Writer,
  writeLeakedNote,
} from '../helpers/team-memory-purge.js';

/** The proposal branches of the remote with their last commit. */
const proposalsOf = (remote: string) =>
  Effect.map(
    gitIn(remote, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/threadnote'),
    listed =>
      new Map(
        EffectArray.map(EffectArray.filter(EffectString.split('\n')(listed), Predicate.isTruthy), line => {
          const [name = '', tip = ''] = EffectString.split(' ')(line);
          return [name, tip] as const;
        }),
      ),
  );

/** Everything that a proposal must leave alone. */
const serverState = (writer: Writer, remote: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return {
      head: yield* gitIn(writer.worktree, 'rev-parse', 'HEAD'),
      index: yield* gitIn(writer.worktree, 'ls-files', '--stage'),
      sequence: writer.role.writer.journal.lastSequence(),
      share: yield* gitIn(remote, 'rev-parse', 'main'),
      status: yield* gitIn(writer.worktree, 'status', '--porcelain', '--ignored'),
      // The store and the recall index; the feed of the first write uploads on its own time.
      store: EffectArray.sort(
        EffectArray.filter(
          yield* fs.readDirectory(writer.home, {recursive: true}),
          entry => !EffectString.startsWith('share/')(entry) && !EffectString.includes('change-feed')(entry),
        ),
        Order.String,
      ),
    };
  });

const proposed = (receipt: Readonly<Record<string, unknown>>) => {
  expect(receipt).toMatchObject({share: SHARE, state: 'proposed'});
  return String(receipt.branch);
};

describe('proposals in a share remote', () => {
  effectIt.live(
    'a proposal is one branch with one file; after a merge, recall finds it and the server deletes the branch',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writer.remember('durable', 'note', 'The nightly build runs at two.');
        yield* eventually('the first note in Git', settled(writer));
        const before = yield* serverState(writer, remote);
        const branch = proposed(yield* writer.propose('wombat', 'The wombat cache evicts after ten minutes.'));
        const open = proposed(yield* writer.propose('numbat', 'The numbat queue has four workers.'));
        expect([...(yield* proposalsOf(remote)).keys()].sort()).toEqual([branch, open].sort());
        expect(yield* gitIn(remote, 'diff', '--name-status', `main...${branch}`)).toBe(`A\t${file('wombat')}`);
        expect(yield* gitIn(remote, 'rev-list', '--count', `main..${branch}`)).toBe('1');
        expect(yield* serverState(writer, remote)).toEqual(before);
        const query = 'wombat cache evicts after ten minutes';
        expect(yield* writer.recall(query)).not.toContain('wombat.md');
        expect(yield* writer.read(`${ROOT}/${file('wombat')}`)).not.toContain('ten minutes');

        const laptop = yield* laptopClone(root, remote);
        yield* gitIn(laptop, 'merge', '--quiet', '--no-ff', '-m', 'merge the proposal', `origin/${branch}`);
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'main');
        yield* refreshed(writer, git);
        yield* eventually(
          'the deletion of the merged branch',
          Effect.map(proposalsOf(remote), found => !found.has(branch)),
        );
        expect(yield* writer.recall(query)).toContain('wombat.md');
        expect([...(yield* proposalsOf(remote)).keys()]).toEqual([open]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.live(
    'a file search still finds a memory after an edit on the server and after a merged proposal',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const origin = 'https://git.example.test/team/app.git';
        const app = yield* makeCitedRepository(root, 'app', origin);
        const laptop = yield* laptopClone(root, remote);
        yield* laptopWrites(laptop, file('file-rule'), citingMemory('file-rule', yield* app.cite(), PROJECT));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'main');
        const writer = yield* start();
        const label = `not checked by the server: ${CITED_FILE}, commit ${app.commit}, file hash ${app.fileHash}`;
        const expectFound = Effect.fnUntraced(function* (text: string) {
          const found = yield* writer.recall('session file', {
            codeRefs: CITED_FILE,
            project: PROJECT,
            repository: origin,
          });
          expect(found, text).toContain(label);
          expect(yield* writer.read(`${ROOT}/${file('file-rule')}`)).toContain(text);
        });
        yield* expectFound('holds a rule of the session file');

        yield* writer.remember('durable', 'file-rule', 'The rule after an edit by its topic.');
        yield* expectFound('after an edit by its topic');
        const replaceUri = `${ROOT}/${file('file-rule')}`;
        const replaced = yield* writer.remember('durable', 'file-rule', 'The rule after a replacement.', SHARE, {
          replaceUri,
        });
        expect(replaced).toMatchObject({memoryUri: replaceUri});
        expect(replaced).not.toHaveProperty('clearedCodeCitations');
        yield* expectFound('after a replacement');
        yield* eventually('the edits in Git', settled(writer));

        const branch = proposed(
          yield* writer.propose('file-rule', 'The rule after a merged proposal.', {
            expectedContentHash: replaced.contentHash,
            replaceUri,
          }),
        );
        yield* gitIn(laptop, 'pull', '--quiet', '--ff-only', 'origin', 'main');
        yield* gitIn(laptop, 'fetch', '--quiet');
        yield* gitIn(laptop, 'merge', '--quiet', '--no-ff', '-m', 'merge the proposal', `origin/${branch}`);
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'main');
        yield* refreshed(writer, git);
        yield* expectFound('after a merged proposal');
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.live(
    'a proposal repairs a memory with citations that a share refuses, and keeps the other citation',
    () =>
      Effect.gen(function* () {
        const {remote, root, start} = yield* setup();
        // The first import of a share refuses such a file, so it comes while the server runs.
        const writer = yield* start();
        const app = yield* makeCitedRepository(root, 'app', 'https://git.example.test/team/app.git');
        const [citation] = yield* app.cite();
        const input = Struct.omit(citation, ['id']);
        const refused = [
          createMemoryCodeCitation({...input, sourceDirty: true}),
          createMemoryCodeCitation({...input, repositoryIdentityKind: 'local'}),
        ];
        const laptop = yield* laptopClone(root, remote);
        const note = citingMemory('file-rule', [...refused, citation], PROJECT);
        yield* laptopWrites(laptop, file('file-rule'), note);
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'main');
        const edit = {replaceUri: `${ROOT}/${file('file-rule')}`};
        const conflict = yield* writer.propose('file-rule', 'The repaired rule.', edit);
        const branch = proposed(
          yield* writer.propose('file-rule', 'The repaired rule.', {
            ...edit,
            expectedContentHash: conflict.contentHash,
          }),
        );
        const repaired = parseMemoryDocument(
          'repaired',
          yield* gitIn(remote, 'show', `${branch}:${file('file-rule')}`),
        );
        expect(repaired).toMatchObject({body: 'The repaired rule.', metadata: {codeCitations: [citation]}});
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.live(
    'a branch that a person edited is deleted when the share has its file, and a newer push stays',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        const edited = proposed(yield* writer.propose('wombat', 'The wombat cache evicts after ten minutes.'));
        const moving = proposed(yield* writer.propose('numbat', 'The numbat queue has four workers.'));
        const laptop = yield* laptopClone(root, remote);
        yield* gitIn(laptop, 'checkout', '--quiet', edited);
        yield* laptopWrites(laptop, file('wombat'), laptopNote('The wombat cache evicts after an hour.', 'wombat'));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', edited);
        yield* gitIn(laptop, 'fetch', '--quiet');
        yield* gitIn(laptop, 'checkout', '--quiet', 'main');
        // One new commit with both files, as a squash merge makes it.
        yield* gitIn(laptop, 'checkout', `origin/${edited}`, '--', file('wombat'));
        yield* gitIn(laptop, 'checkout', `origin/${moving}`, '--', file('numbat'));
        yield* gitIn(laptop, 'commit', '--quiet', '-m', 'squash');
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'main');
        // A person pushes to the other branch between the read of the server and its delete.
        const services = yield* Effect.context<Effect.Services<ReturnType<typeof laptopWrites>>>();
        let newer = '';
        git.state.onPush = args =>
          Effect.gen(function* () {
            if (newer !== '' || !EffectString.endsWith(`:refs/heads/${moving}`)(args.at(-1) ?? '')) return undefined;
            yield* gitIn(laptop, 'checkout', '--quiet', moving);
            yield* laptopWrites(laptop, file('numbat'), laptopNote('The numbat queue has six workers.', 'numbat'));
            newer = yield* gitIn(laptop, 'rev-parse', 'HEAD');
            yield* gitIn(laptop, 'push', '--quiet', 'origin', moving);
            return undefined;
          }).pipe(Effect.provideContext(services), Effect.orDie);
        yield* refreshed(writer, git);
        yield* eventually(
          'the deletion of the merged branch and the newer push',
          Effect.map(proposalsOf(remote), found => !found.has(edited) && newer !== ''),
        );
        yield* refreshed(writer, git);
        expect(yield* proposalsOf(remote)).toEqual(new Map([[moving, newer]]));
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.live(
    'a purge deletes the proposals of the purged memory, moves a safe one to the new history, and names the others',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const hashOf = (topic: string, text: string) =>
          Effect.map(writer.propose(topic, text), refused => String(refused.contentHash));
        const copy = proposed(yield* writer.propose('copied-note', SECRET));
        const safe = proposed(yield* writer.propose('wombat', 'The wombat cache evicts after ten minutes.'));
        const samePath = proposed(
          yield* writer.propose('leaked-note', 'The note without its secret.', {
            expectedContentHash: yield* hashOf('leaked-note', 'The note without its secret.'),
          }),
        );
        const outdated = proposed(
          yield* writer.propose('after-note', 'The proposed note after the leak.', {
            expectedContentHash: yield* hashOf('after-note', 'The proposed note after the leak.'),
          }),
        );
        const edited = proposed(yield* writer.propose('numbat', 'The numbat queue has four workers.'));
        const laptop = yield* laptopClone(root, remote);
        yield* gitIn(laptop, 'checkout', '--quiet', edited);
        yield* laptopWrites(laptop, file('numbat'), laptopNote('The numbat queue has six workers.', 'numbat'));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', edited);
        yield* writer.remember('durable', 'after-note', 'The newer note after the leak.');
        yield* eventually('the newer note in Git', settled(writer));
        expect((yield* proposalsOf(remote)).size).toBe(5);
        const content = yield* gitIn(remote, 'show', `${safe}:${file('wombat')}`);

        // The first push of a proposal branch finds no remote: the purge waits and does the step again. The first move
        // of the safe branch meets a short failure of the host.
        let failures = 0;
        let refusals = 0;
        git.state.onPush = args =>
          Effect.sync(() => {
            const refspec = args.at(-1) ?? '';
            if (failures === 0 && EffectString.includes('threadnote/proposal/')(refspec)) {
              failures += 1;
              return gitResult('', 128, 'fatal: unable to access remote: Could not resolve host');
            }
            if (refusals > 0 || !EffectString.endsWith(`:refs/heads/${safe}`)(refspec)) return undefined;
            refusals += 1;
            return gitResult(`!\t${refspec}\t[remote rejected] (internal server error)\n`, 1);
          });
        const status = yield* purge(writer);
        expect(status).toMatchObject({state: 'success'});
        expect([failures, refusals]).toEqual([1, 1]);
        expect([...(status?.deletedProposals ?? [])].sort()).toEqual([copy, edited, outdated, samePath].sort());
        expect([...(yield* proposalsOf(remote)).keys()]).toEqual([safe]);
        expect(yield* gitIn(remote, 'show', `${safe}:${file('wombat')}`)).toBe(content);
        expect(yield* gitIn(remote, 'diff', '--name-status', `main...${safe}`)).toBe(`A\t${file('wombat')}`);
        expect(yield* gitIn(remote, 'rev-list', '--count', `main..${safe}`)).toBe('1');
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* leaksIn(writer.home)).toEqual([]);
        // The purged text cannot come back as a proposal, and a new purge finds nothing to do for the open one.
        expect(yield* writer.propose('copied-note', SECRET)).toMatchObject({failureCode: 'content-purged'});
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a purge checks each commit of a branch: old and unrelated text goes, and a branch with deletions stays',
    () =>
      Effect.gen(function* () {
        const {remote, root, start} = yield* setup();
        const writer = yield* start();
        const leaked = proposed(yield* writer.propose('leaked-note', SECRET));
        const open = proposed(yield* writer.propose('wombat', 'The wombat cache evicts after ten minutes.'));
        const laptop = yield* laptopClone(root, remote);
        const fs = yield* FileSystem.FileSystem;
        const branchOf = (
          name: string,
          make: Effect.Effect<unknown, unknown, Effect.Services<ReturnType<typeof laptopWrites>>>,
        ) =>
          Effect.gen(function* () {
            const branch = `threadnote/proposal/${name}`;
            yield* gitIn(laptop, 'checkout', '--quiet', '-b', branch, 'origin/main');
            yield* make;
            yield* gitIn(laptop, 'commit', '--quiet', '-m', name);
            yield* gitIn(laptop, 'push', '--quiet', 'origin', branch);
            yield* gitIn(laptop, 'checkout', '--quiet', '--force', 'main');
            return branch;
          });
        const secretThenRemoved = Effect.gen(function* () {
          yield* laptopWrites(laptop, file('numbat'), laptopNote(SECRET, 'numbat'));
          yield* gitIn(laptop, 'rm', '--quiet', file('numbat'));
        });
        const hidden = yield* branchOf('hidden', secretThenRemoved);
        const unrelated = yield* branchOf(
          'unrelated',
          Effect.gen(function* () {
            yield* gitIn(laptop, 'checkout', '--quiet', '--orphan', 'unrelated');
            yield* secretThenRemoved;
            yield* gitIn(laptop, 'commit', '--quiet', '-m', 'without the note');
            yield* gitIn(laptop, 'branch', '--quiet', '--force', 'threadnote/proposal/unrelated');
            yield* gitIn(laptop, 'checkout', '--quiet', 'threadnote/proposal/unrelated');
            yield* fs.writeFileString(`${laptop}/README.md`, 'A branch without a common commit.\n');
            yield* gitIn(laptop, 'add', '.');
          }),
        );
        const large = yield* branchOf(
          'large',
          Effect.gen(function* () {
            for (let index = 0; index <= 100; index += 1)
              yield* fs.writeFileString(`${laptop}/file-${index}`, `${index}\n`);
            yield* gitIn(laptop, 'add', '.');
          }),
        );
        const deletes = yield* branchOf(
          'deletes',
          Effect.gen(function* () {
            const commit = yield* gitIn(laptop, 'rev-parse', 'HEAD');
            yield* gitIn(laptop, 'mv', file('release-train'), file('renamed-train'));
            yield* gitIn(laptop, 'update-index', '--add', '--cacheinfo', `160000,${commit},module`);
          }),
        );
        const before = yield* proposalsOf(remote);
        // A crash during the import of a proposal commit leaves its ref in the clone.
        yield* gitIn(writer.worktree, 'update-ref', 'refs/threadnote/proposal-build', `origin/${leaked}`);
        const status = yield* purge(writer);
        expect(status).toMatchObject({state: 'success'});
        expect([...(status?.deletedProposals ?? [])].sort()).toEqual([hidden, large, leaked, unrelated].sort());
        expect(yield* proposalsOf(remote)).toEqual(
          new Map(EffectArray.map([deletes, open], name => [name, before.get(name)])),
        );
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.live(
    'a purge whose forced push is rejected still deletes the proposal of the purged memory, and only that one',
    () =>
      Effect.gen(function* () {
        const {remote, root, start} = yield* setup();
        const writer = yield* start();
        const open = proposed(yield* writer.propose('wombat', 'The wombat cache evicts after ten minutes.'));
        yield* writeLeakedNote(writer);
        const copy = proposed(yield* writer.propose('copied-note', SECRET));
        // A person updates the branch from the share. The text that the merge brings in is no change of the branch.
        const laptop = yield* laptopClone(root, remote);
        yield* gitIn(laptop, 'checkout', '--quiet', open);
        yield* gitIn(laptop, 'merge', '--quiet', '-m', 'update the branch', 'origin/main');
        yield* gitIn(laptop, 'push', '--quiet', 'origin', open);
        yield* gitIn(remote, 'config', 'receive.denyNonFastForwards', 'true');
        expect(yield* purge(writer, LEAKED_URI)).toMatchObject({deletedProposals: [copy], state: 'partial'});
        expect([...(yield* proposalsOf(remote)).keys()]).toEqual([open]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  const setTrue = (remote: string, ...settings: readonly string[]) =>
    Effect.forEach(settings, setting => gitIn(remote, 'config', setting, 'true'));
  for (const [name, obstruct] of [
    ['refuses deletions', (remote: string) => setTrue(remote, 'receive.denyDeletes')],
    [
      'refuses deletions and forced pushes',
      (remote: string) => setTrue(remote, 'receive.denyDeletes', 'receive.denyNonFastForwards'),
    ],
    [
      'keeps a lock on the branch',
      (remote: string, branch: string) =>
        Effect.flatMap(FileSystem.FileSystem, fs => fs.writeFileString(`${remote}/refs/heads/${branch}.lock`, '')),
    ],
  ] as const)
    effectIt.live(
      `a purge ends and names the proposal when the remote ${name}`,
      () =>
        Effect.gen(function* () {
          const {remote, start} = yield* setup();
          const writer = yield* start();
          yield* writeLeakedNote(writer);
          const copy = proposed(yield* writer.propose('copied-note', SECRET));
          yield* obstruct(remote, copy);
          const status = yield* purge(writer);
          expect(status).toMatchObject({state: 'partial', undeletedProposals: [copy]});
          expect(status?.deletedProposals).toBeUndefined();
          expect(status?.hint).toContain('undeletedProposals');
          // The share takes writes again.
          expect(yield* writer.remember('durable', 'next-note', 'The next note.')).toMatchObject({share: SHARE});
        }).pipe(provideTestLayer(ApplicationLayer)),
      120_000,
    );

  effectIt.live(
    'a purge that cannot read a draft in another ref in time is no success, because a copy of the draft can stay',
    () =>
      Effect.gen(function* () {
        const {git, objectStore, remote, root, start} = yield* setup();
        const writer = yield* start();
        const text = 'The wombat cache evicts after ten minutes.';
        const draft = proposed(yield* writer.propose('leaked-note', text));
        const copy = proposed(yield* writer.propose('copied-note', text));
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        const nested = 'threadnote/proposal/nested';
        yield* gitIn(laptop, 'checkout', '--quiet', '-b', nested);
        yield* gitIn(laptop, 'rm', '--quiet', LEAKED);
        yield* laptopWrites(laptop, `${LEAKED}/below`, 'A file below the path of the memory.\n');
        yield* gitIn(laptop, 'push', '--quiet', 'origin', nested);
        const tip = yield* gitIn(laptop, 'rev-parse', 'HEAD');
        // The nested branch stops each read of the path in all refs, and the read of its own commits.
        git.state.onRun = args =>
          args.includes('log') &&
          (args.includes(tip) ||
            (args.at(-1) === LEAKED && EffectArray.some(args, EffectString.startsWith('--remotes'))))
            ? Effect.never
            : noAnswer;
        const status = yield* purge(writer);
        expect(status).toMatchObject({state: 'partial'});
        expect([...(status?.deletedProposals ?? [])].sort()).toEqual([draft, nested].sort());
        expect([...(yield* proposalsOf(remote)).keys()]).toEqual([copy]);
        // The record in the object store has the reason too, so a restart keeps it.
        const stored = yield* objectStore.get(`${PURGE_PREFIX}${status?.id ?? ''}.json`);
        expect(new TextDecoder().decode(stored)).toContain('"refsUnread":true');

        git.state.onRun = undefined;
        expect(yield* purge(writer, status?.id)).toMatchObject({state: 'success'});
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.live(
    'a purge that starts while a proposal waits for its push still finds the branch',
    () =>
      Effect.gen(function* () {
        const {git, remote, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const pushing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        git.state.onPush = args =>
          EffectString.includes('threadnote/proposal/')(args.at(-1) ?? '')
            ? Deferred.succeed(pushing, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(noAnswer),
              )
            : noAnswer;
        const proposal = yield* Effect.forkChild(writer.propose('copied-note', SECRET));
        yield* Deferred.await(pushing);
        const {id} = yield* writer.role.purges.start({reason: REASON, target: LEAKED_URI});
        // Without the network permit of the proposal, the purge ends in this time and misses the branch.
        yield* Effect.timeoutOption(eventually('the purge', finished(writer.role, id)), 5000);
        yield* Deferred.succeed(release, undefined);
        const branch = proposed(yield* Fiber.join(proposal));
        yield* eventually('the purge', finished(writer.role, id));
        expect(writer.role.purges.status(id)).toMatchObject({deletedProposals: [branch], state: 'success'});
        expect((yield* proposalsOf(remote)).size).toBe(0);
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );
});
