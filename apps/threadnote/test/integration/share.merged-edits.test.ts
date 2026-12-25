import {Array as EffectArray, Effect, FileSystem} from 'effect';
import * as EffectString from 'effect/String';
import {basename, dirname, join} from '@threadnote/testing/node-path';
import {describe, expect} from 'vitest';
import {
  runShareInit as runShareInitEffect,
  runSharePublish as runSharePublishEffect,
  runShareUnpublish as runShareUnpublishEffect,
} from '@threadnote/threadnote/effect/share';
import {readMemoryWithRelocations} from '@threadnote/memory/relocation';
import {writeDurableMemory} from '@threadnote/threadnote/mcp/server/memory';
import {runRemember} from '@threadnote/threadnote/memory/index';
import {runSharePublishTool} from '@threadnote/threadnote/mcp/server/share';
import {SHARE_PURGE_TOMBSTONE_FILE} from '@threadnote/threadnote/share/purge_tombstone';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {
  canonicalResourceFile,
  commitIn,
  failureOf,
  note,
  noteFile,
  rewriteTest,
  runPrinted,
  tombstonesOf,
  withEnvironment,
  writeIn,
} from '../helpers/share-sync.js';
import {gitIn} from '../helpers/team-memory-server.js';

const EDITED = noteFile('edited-note');
/** A memory with the header times that each edit changes. */
const edit = (hour: number, first: string, last: string) =>
  EffectString.replace(
    'memory_id:',
    `timestamp: 2026-01-01T0${hour}:00:00.000Z\nupdated_at: 2026-01-01T0${hour}:00:00.000Z\nmemory_id:`,
  )(note('edited-note', `${first}\n\nOne.\n\nTwo.\n\nThree.\n\n${last}\nupdated_at: a line of the text ${last}`));

const PERSONAL = 'threadnote://user/denys/memories/durable/projects/mobile-app/mine.md';
const writePersonal = (home: string) => {
  const file = canonicalResourceFile(home, PERSONAL);
  return Effect.as(writeIn(dirname(file), basename(file), note('mine', 'Mine.')), file);
};

describe('two people change the same shared memory', () => {
  for (const mine of [2, 3])
    rewriteTest(
      `edits of different parts merge without a person, and the later time stays, laptop at ${mine}`,
      fixture =>
        Effect.gen(function* () {
          const {onRemote, seed, stored, sync, worktree} = fixture;
          yield* commitIn(seed, 'base', {[EDITED]: edit(1, 'First.', 'Last.')});
          yield* gitIn(seed, 'push', 'origin', 'main');
          yield* sync();
          yield* commitIn(seed, 'colleague', {[EDITED]: edit(5 - mine, 'First, by a colleague.', 'Last.')});
          yield* gitIn(seed, 'push', 'origin', 'main');
          // Two local commits: each one stops the rebase.
          yield* commitIn(worktree, 'laptop', {[EDITED]: edit(0, 'First.', 'Last, by me.')});
          yield* writeIn(worktree, EDITED, edit(mine, 'First.', 'Last, by the laptop.'));
          yield* withEnvironment('GIT_EDITOR', 'false', sync());
          const merged = edit(3, 'First, by a colleague.', 'Last, by the laptop.');
          expect(yield* onRemote(EDITED)).toBe(EffectString.trim(merged));
          expect(yield* (yield* FileSystem.FileSystem).readFileString(join(worktree, EDITED))).toBe(merged);
          expect(yield* stored(EDITED)).toContain('First, by a colleague.');
          expect(yield* stored(EDITED)).toContain('Last, by the laptop.');
        }),
    );

  rewriteTest('edits of the same text stop with steps that work, and no conflict marker reaches the team', fixture =>
    Effect.gen(function* () {
      const {config, home, onRemote, root, seed, stored, sync, worktree} = fixture;
      yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First.', 'By a colleague.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* writeIn(worktree, EDITED, edit(3, 'First.', 'By the laptop.'));
      const steps = yield* failureOf(sync());
      expect(steps).toContain(EDITED);
      // Somebody runs the steps without a change of the file.
      expect(yield* runPrinted(root, EffectString.split('To go back')(steps)[0], '', '')).toHaveLength(2);
      expect(yield* onRemote(EDITED)).toContain('By a colleague.');
      yield* writePersonal(home);
      for (const refused of [yield* failureOf(sync()), yield* failureOf(runSharePublishEffect(config, PERSONAL, {}))])
        expect(refused).toMatch(new RegExp(`${EDITED}.*conflict markers`, 'u'));
      expect(yield* onRemote(EDITED)).not.toContain('<<<<<<<');
      expect(yield* stored(EDITED)).not.toContain('<<<<<<<');
      yield* writeIn(worktree, EDITED, edit(3, 'First.', 'By both.'));
      yield* sync();
      for (const text of [yield* onRemote(EDITED), yield* stored(EDITED)]) expect(text).toContain('By both.');
    }),
  );

  for (const surface of ['command', 'agent tool'] as const)
    rewriteTest(`a publish by ${surface} follows newer commits of the remote`, fixture =>
      Effect.gen(function* () {
        const {config, home, onRemote, seed, stored} = fixture;
        const file = yield* writePersonal(home);
        yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First.', 'By a colleague.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        const published =
          surface === 'command'
            ? (yield* captureConsole(runSharePublishEffect(config, PERSONAL, {}))).output
            : JSON.stringify(yield* runSharePublishTool(config, PERSONAL, {}));
        expect(published).toContain(`Published ${PERSONAL}`);
        expect(yield* onRemote(noteFile('mine'))).toContain('Mine.');
        expect(yield* stored(noteFile('mine'))).toContain('Mine.');
        expect(yield* stored(EDITED)).toContain('By a colleague.');
        expect(yield* (yield* FileSystem.FileSystem).exists(file)).toBe(false);
      }),
    );

  for (const surface of ['command', 'agent tool'] as const)
    rewriteTest(`a replace by ${surface} follows newer commits of the remote and keeps both edits`, fixture =>
      Effect.gen(function* () {
        const {config, onRemote, seed, stored, sync} = fixture;
        const uri = `threadnote://user/denys/memories/shared/default/${EDITED}`;
        const body = (text: string) => EffectArray.join(EffectString.split('\n\n')(text).slice(1), '\n\n');
        yield* commitIn(seed, 'base', {[EDITED]: edit(1, 'First.', 'Last.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First, by a colleague.', 'Last.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        const text = body(edit(3, 'First.', 'Last, by me.'));
        const output =
          surface === 'command'
            ? (yield* captureConsole(runRemember(config, {kind: 'durable', replace: uri, text}))).output
            : JSON.stringify(
                yield* writeDurableMemory(config, {
                  bodyText: text,
                  metadata: {
                    kind: 'durable',
                    project: 'mobile-app',
                    sourceAgentClient: 'claude',
                    status: 'active',
                    timestamp: '2026-01-01T03:00:00.000Z',
                    topic: 'edited-note',
                  },
                  replaceUri: uri,
                }),
              );
        expect(output).toContain(`Updated shared memory: ${uri}`);
        expect(output).not.toContain('"isError":true');
        // The merged edit is not known here, so the result has no hash for another replace.
        expect(output).toContain('Read it again before you replace it.');
        expect(output).not.toContain('contentHash');
        for (const saved of [yield* onRemote(EDITED), yield* stored(EDITED)]) {
          expect(saved).toContain('First, by a colleague.');
          expect(saved).toContain('Last, by me.');
        }
      }),
    );

  rewriteTest('an unpublish follows newer commits of the remote', fixture =>
    Effect.gen(function* () {
      const {config, home, onRemote, seed, stored} = fixture;
      const file = yield* writePersonal(home);
      yield* runSharePublishEffect(config, PERSONAL, {});
      yield* gitIn(seed, 'pull', '--quiet', '--rebase', 'origin', 'main');
      yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First.', 'By a colleague.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      const uri = `threadnote://user/denys/memories/shared/default/${noteFile('mine')}`;
      expect((yield* captureConsole(runShareUnpublishEffect(config, uri, {}))).output).toContain(`Unpublished ${uri}`);
      expect(yield* failureOf(onRemote(noteFile('mine')))).not.toBe('no failure');
      expect(yield* stored(noteFile('mine'))).toBeUndefined();
      // The old address leads to the personal memory, as after each unpublish.
      expect(JSON.stringify(yield* readMemoryWithRelocations(config, uri))).toContain('Mine.');
      expect(yield* stored(EDITED)).toContain('By a colleague.');
      expect(yield* (yield* FileSystem.FileSystem).readFileString(file)).toContain('Mine.');
    }),
  );

  for (const [who, message] of [
    ['a colleague', `the team deleted ${EDITED} and you changed it`],
    ['the laptop', `you deleted ${EDITED} and the team changed it`],
  ] as const)
    rewriteTest(`the steps for a memory that ${who} deleted keep it deleted`, fixture =>
      Effect.gen(function* () {
        const {onRemote, root, seed, stored, sync, worktree} = fixture;
        const [deletes, edits] = who === 'a colleague' ? [seed, worktree] : [worktree, seed];
        yield* gitIn(deletes, 'rm', '--quiet', EDITED);
        yield* commitIn(deletes, 'delete');
        yield* commitIn(edits, 'edit', {[EDITED]: edit(2, 'First.', 'A new end.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        const steps = yield* failureOf(sync());
        expect(steps).toContain(message);
        yield* runPrinted(root, EffectString.split('To go back')(steps)[0], '', '');
        yield* sync();
        expect(yield* failureOf(onRemote(EDITED))).not.toBe('no failure');
        expect(yield* stored(EDITED)).toBeUndefined();
      }),
    );

  rewriteTest('a second init with the same address names the sync', ({config, remote}) =>
    Effect.gen(function* () {
      expect(yield* failureOf(runShareInitEffect(config, remote, {}))).toContain(
        'threadnote share sync --team default',
      );
      expect(yield* failureOf(runShareInitEffect(config, `${remote}-2`, {}))).toContain('Remove it first');
    }),
  );

  rewriteTest('a publish that cannot follow the remote keeps the personal copy and names the last step', fixture =>
    Effect.gen(function* () {
      const {config, home, seed, worktree} = fixture;
      const file = yield* writePersonal(home);
      yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First.', 'By a colleague.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* commitIn(worktree, 'laptop', {[EDITED]: edit(3, 'First.', 'By the laptop.')});
      const failure = yield* failureOf(runSharePublishEffect(config, PERSONAL, {}));
      expect(failure).toContain('reported conflicts');
      expect(failure).toContain(`\`threadnote share publish ${PERSONAL}`);
      expect(yield* (yield* FileSystem.FileSystem).exists(file)).toBe(true);
    }),
  );

  for (const surface of ['command', 'agent tool'] as const)
    rewriteTest(`a publish by ${surface} does not bring back a memory that the team purged`, fixture =>
      Effect.gen(function* () {
        const {config, home, onRemote, seed} = fixture;
        const publish =
          surface === 'command'
            ? failureOf(runSharePublishEffect(config, PERSONAL, {}))
            : Effect.map(runSharePublishTool(config, PERSONAL, {}), result => JSON.stringify(result));
        yield* writePersonal(home);
        yield* runSharePublishEffect(config, PERSONAL, {});
        // The first publish reached the team, but the personal copy stayed.
        const file = yield* writePersonal(home);
        yield* gitIn(seed, 'pull', '--quiet', '--rebase', 'origin', 'main');
        yield* gitIn(seed, 'rm', '--quiet', noteFile('mine'));
        const purged = yield* gitIn(seed, 'show', `HEAD:${noteFile('mine')}`);
        yield* commitIn(seed, 'purge', {[SHARE_PURGE_TOMBSTONE_FILE]: tombstonesOf([`${purged}\n`], noteFile('mine'))});
        yield* gitIn(seed, 'push', 'origin', 'main');
        expect(yield* publish).toContain('The team purged this text, or deleted');
        // The clone knows the purge now.
        expect(yield* publish).toContain('The team purged this text');
        expect(yield* failureOf(onRemote(noteFile('mine')))).not.toBe('no failure');
        expect(yield* (yield* FileSystem.FileSystem).exists(file)).toBe(true);
      }),
    );
});
