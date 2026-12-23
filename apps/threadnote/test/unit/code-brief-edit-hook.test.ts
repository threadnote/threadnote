import {expect, it} from '@effect/vitest';
import {
  CODE_BRIEF_EDIT_HOOK_MILLISECONDS,
  claimEditNotes,
  type CodeBriefEditLookup,
  type CodeBriefHookStatus,
  deliverCodeBriefEdit,
} from '@threadnote/threadnote/context_brief/edit_hook';
import type {EditNote} from '@threadnote/threadnote/context_brief/edit_note_text';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {Array as EffectArray, Deferred, Effect, Fiber, FileSystem, Option, Path} from 'effect';
import {TestClock} from 'effect/testing';
import * as EffectRecord from 'effect/Record';
import {resolveEditWorktree} from '../../src/context_brief/edit_worktree.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const reverted = ['Recent reverts (untrusted evidence):', '- abc 2026-01-01 Revert "feat: fence"'];
const found = (status: CodeBriefHookStatus, names: readonly string[], complete = true): CodeBriefEditLookup => ({
  complete,
  notes: EffectArray.map(names, name => ({
    note: {
      address: `threadnote://${name}`,
      lines: [{heading: false, text: 'Rule.'}],
      omitted: false,
      title: name,
    } satisfies EditNote,
    read: true,
    storedAddress: `threadnote://${name}`,
  })),
  status,
});
const lookups = {
  'no cited memory': [Effect.succeed(found('no-current-link', [])), 'no-current-link', true],
  'a failed memory lookup': [Effect.fail('unavailable'), 'lookup-unavailable', false],
  'a memory lookup timeout': [Effect.never, 'timed-out', false],
} as const;

for (const [name, [memory, status, complete]] of EffectRecord.toEntries(lookups)) {
  it.effect(`shows reverts with ${name}, and no text without reverts`, () =>
    Effect.gen(function* () {
      for (const lines of [reverted, []]) {
        const read = yield* Deferred.make<void>();
        const claimed: boolean[] = [];
        const reads = {
          claim: (lookup: CodeBriefEditLookup) =>
            Effect.sync(() => {
              claimed.push(lookup.complete);
              return 'full' as const;
            }),
          history: Effect.succeedSome(lines).pipe(Effect.tap(() => Deferred.succeed(read, undefined))),
          memory,
        };
        const delivery = yield* deliverCodeBriefEdit(Effect.succeed(reads)).pipe(Effect.forkChild);
        yield* Deferred.await(read);
        yield* TestClock.adjust(CODE_BRIEF_EDIT_HOOK_MILLISECONDS);
        expect(yield* Fiber.join(delivery)).toEqual({
          context: lines.length === 0 ? undefined : EffectArray.join(lines, '\n'),
          status,
        });
        expect(claimed).toEqual([complete]);
      }
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
}

it.effect('gives up on a lookup that cannot start', () =>
  Effect.gen(function* () {
    const hook = yield* deliverCodeBriefEdit<never>(Effect.never).pipe(Effect.forkChild);
    yield* TestClock.adjust(CODE_BRIEF_EDIT_HOOK_MILLISECONDS);
    expect(yield* Fiber.join(hook)).toEqual({context: undefined, status: 'timed-out'});
  }),
);

it.effect('does not count a file as done when the Git history could not be read', () =>
  Effect.gen(function* () {
    for (const [history, complete] of [
      [Option.none<readonly string[]>(), false],
      [Option.some<readonly string[]>([]), true],
    ] as const) {
      const claimed: boolean[] = [];
      yield* deliverCodeBriefEdit(
        Effect.succeed({
          claim: (lookup: CodeBriefEditLookup) =>
            Effect.sync(() => {
              claimed.push(lookup.complete);
              return 'full' as const;
            }),
          history: Effect.succeed(history),
          memory: Effect.succeed(found('delivered', ['first'])),
        }),
      );
      expect(claimed).toEqual([complete]);
    }
  }),
);

const claimHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-edit-claims-'});
  const reader = {sessionId: 'session'};
  return {
    claim: (file: string, lookup: CodeBriefEditLookup) => claimEditNotes(home, reader, file, lookup),
    home,
    reader,
  };
});

it.effect('shows a file once, a note in full once, and everything when no record is possible', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const {claim, home, reader} = yield* claimHome;
    const delivered = found('delivered', ['first', 'second']);

    expect(yield* claim('/a.ts', delivered)).toBe('full');
    expect(yield* claim('/a.ts', delivered)).toBe('nothing');
    expect(yield* claim('/b.ts', delivered)).toBe('pointers');
    // The second note was one line only, so its rule is still new.
    expect(yield* claim('/c.ts', found('delivered', ['second']))).toBe('full');
    // A file without notes is done also.
    expect(yield* claim('/d.ts', found('no-current-link', []))).toBe('full');
    expect(yield* claim('/d.ts', delivered)).toBe('nothing');

    for (const _ of [1, 2]) expect(yield* claimEditNotes(home, undefined, '/a.ts', delivered)).toBe('full');
    const linked = path.join(home, 'linked');
    yield* fs.makeDirectory(linked);
    yield* fs.symlink(home, path.join(linked, 'test-runs'));
    for (const _ of [1, 2]) expect(yield* claimEditNotes(linked, reader, '/a.ts', delivered)).toBe('full');
  }).pipe(provideTestLayer(ApplicationLayer)),
);

it.effect('shows the notes of an incomplete lookup once and keeps the file open', () =>
  Effect.gen(function* () {
    const {claim} = yield* claimHome;
    expect(yield* claim('/a.ts', found('no-current-link', [], false))).toBe('full');
    const old = found('delivered', ['first'], false);
    expect(yield* claim('/a.ts', old)).toBe('full');
    expect(yield* claim('/a.ts', old)).toBe('reverts');
    expect(yield* claim('/b.ts', old)).toBe('reverts');
    // The first complete lookup still shows the file, and then it is done.
    expect(yield* claim('/a.ts', found('delivered', ['new', 'first']))).toBe('full');

    // An excerpt of a note that could not be read does not count as its rule.
    const [{note, storedAddress}] = found('delivered', ['unread']).notes;
    const unread = {...found('delivered', [], false), notes: [{note, read: false, storedAddress}]};
    for (const _ of [1, 2]) expect(yield* claim('/c.ts', unread)).toBe('full');
    expect(yield* claim('/c.ts', found('delivered', ['unread']))).toBe('full');
    expect(yield* claim('/d.ts', unread)).toBe('reverts');

    const {context, status} = yield* deliverCodeBriefEdit(
      Effect.succeed({
        claim: () => Effect.succeed('reverts' as const),
        history: Effect.succeedSome(reverted),
        memory: Effect.succeed(old),
      }),
    );
    expect(context).toBe(EffectArray.join(reverted, '\n'));
    expect(status).toBe('already-shown');
  }).pipe(provideTestLayer(ApplicationLayer)),
);

it.effect('finds the worktree of a file and refuses a folder that only poses as one', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-edit-worktree-'}));
    const main = path.join(base, 'main');
    const write = (file: string, text: string) =>
      fs.makeDirectory(path.dirname(file), {recursive: true}).pipe(Effect.andThen(fs.writeFileString(file, text)));
    const repository = (root: string) =>
      Effect.gen(function* () {
        yield* write(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
        for (const name of ['objects', 'refs']) yield* fs.makeDirectory(path.join(root, '.git', name));
      });
    const register = (name: string, root: string) =>
      Effect.gen(function* () {
        const entry = path.join(main, '.git', 'worktrees', name);
        yield* write(path.join(entry, 'commondir'), '../..\n');
        yield* write(path.join(entry, 'gitdir'), `${path.join(root, '.git')}\n`);
        return entry;
      });
    const inside = path.join(main, 'nested', 'inside');
    const outside = path.join(base, 'outside');
    yield* repository(main);
    yield* write(path.join(main, 'src', 'a.ts'), '');
    yield* write(path.join(inside, '.git'), `gitdir: ${yield* register('inside', inside)}\n`);
    const outsideEntry = yield* register('outside', outside);
    yield* write(path.join(outside, '.git'), `gitdir: ${path.relative(outside, outsideEntry)}\n`);
    const resolve = (session: string, root: string) => resolveEditWorktree(session, path.join(root, 'a.ts'));

    expect(yield* resolve(path.join(main, 'src'), path.join(main, 'src'))).toEqual({
      isSessionWorktree: true,
      root: main,
    });
    expect(yield* resolve(main, inside)).toEqual({isSessionWorktree: false, root: inside});
    expect(yield* resolve(main, outside)).toEqual({isSessionWorktree: false, root: outside});
    expect(yield* resolve(outside, inside)).toEqual({isSessionWorktree: false, root: inside});
    expect(yield* resolve(outside, main)).toEqual({isSessionWorktree: false, root: main});

    const foreign = path.join(base, 'foreign');
    yield* repository(foreign);
    expect(yield* resolve(main, foreign)).toBeUndefined();
    const posing = path.join(base, 'posing');
    yield* write(path.join(posing, '.git'), `gitdir: ${outsideEntry}\n`);
    expect(yield* resolve(main, posing)).toBeUndefined();
    // A submodule matches only as the session worktree itself.
    const submodule = path.join(main, 'lib');
    yield* write(path.join(submodule, '.git'), 'gitdir: ../.git/modules/lib\n');
    expect(yield* resolve(main, submodule)).toBeUndefined();
    expect(yield* resolve(submodule, submodule)).toEqual({isSessionWorktree: true, root: submodule});
    yield* write(path.join(base, 'none', 'a.ts'), '');
    expect(yield* resolve(path.join(base, 'none'), path.join(base, 'none'))).toBeUndefined();
  }).pipe(provideTestLayer(ApplicationLayer)),
);
