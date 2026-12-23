import {expect, it} from '@effect/vitest';
import {
  CODE_BRIEF_EDIT_HOOK_MILLISECONDS,
  claimEditNotes,
  type CodeBriefEditLookup,
  type CodeBriefHookStatus,
  deliverCodeBriefEdit,
  isCompleteEditLookup,
} from '@threadnote/threadnote/context_brief/edit_hook';
import type {EditNote} from '@threadnote/threadnote/context_brief/edit_note_text';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {Array as EffectArray, Deferred, Effect, Fiber, FileSystem, Path} from 'effect';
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
              return {full: true};
            }),
          history: Effect.succeed(lines).pipe(Effect.tap(() => Deferred.succeed(read, undefined))),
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
    const hook = yield* deliverCodeBriefEdit<never, never, never, never, never>(Effect.never).pipe(Effect.forkChild);
    yield* TestClock.adjust(CODE_BRIEF_EDIT_HOOK_MILLISECONDS);
    expect(yield* Fiber.join(hook)).toEqual({context: undefined, status: 'timed-out'});
  }),
);

it.effect('shows a file once, a note in full once, and everything when no record is possible', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-edit-claims-'});
    const reader = {sessionId: 'session'};
    const claim = (file: string, lookup: CodeBriefEditLookup) => claimEditNotes(home, reader, file, lookup);
    const delivered = found('delivered', ['first', 'second']);

    // Each lookup that did not finish can run again.
    const unfinished = found('no-current-link', [], false);
    expect(yield* claim('/a.ts', unfinished)).toEqual({full: true});
    expect(yield* claim('/a.ts', delivered)).toEqual({full: true});
    expect(yield* claim('/a.ts', delivered)).toBeUndefined();
    expect(yield* claim('/b.ts', delivered)).toEqual({full: false});
    // The second note was one line only, so its rule is still new.
    expect(yield* claim('/c.ts', found('delivered', ['second']))).toEqual({full: true});
    // A file without notes is done also.
    expect(yield* claim('/d.ts', found('no-current-link', []))).toEqual({full: true});
    expect(yield* claim('/d.ts', delivered)).toBeUndefined();

    for (const _ of [1, 2]) expect(yield* claimEditNotes(home, undefined, '/a.ts', delivered)).toEqual({full: true});
    const linked = path.join(home, 'linked');
    yield* fs.makeDirectory(linked);
    yield* fs.symlink(home, path.join(linked, 'test-runs'));
    for (const _ of [1, 2]) expect(yield* claimEditNotes(linked, reader, '/a.ts', delivered)).toEqual({full: true});
  }).pipe(provideTestLayer(ApplicationLayer)),
);

it('counts a lookup as complete only when nothing can be hidden', () => {
  const lookup = (gaps: readonly string[], reason?: string) =>
    isCompleteEditLookup(gaps, reason === undefined ? [{}] : [{citationReceipts: [{reason}]}]);
  expect(lookup([])).toBe(true);
  expect(lookup([], 'citation-limit')).toBe(true);
  expect(lookup(['code-anchor-recall-no-active-memory', 'code-anchor-recall-truncated'])).toBe(true);
  for (const gap of [
    'code-anchor-recall-unavailable',
    'code-anchor-read-budget-exhausted',
    'code-anchor-resolution-unavailable',
    'memory-citation-budget-exhausted',
  ])
    expect(lookup([gap])).toBe(false);
  for (const reason of ['graph-stale', 'repository-unavailable', 'validation-error'])
    expect(lookup([], reason)).toBe(false);
});

it.effect('finds the worktree of a file and refuses a folder that only poses as one', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-edit-worktree-'}));
    const main = path.join(base, 'main');
    const write = (file: string, text: string) =>
      fs.makeDirectory(path.dirname(file), {recursive: true}).pipe(Effect.andThen(fs.writeFileString(file, text)));
    const register = (name: string, root: string) =>
      Effect.gen(function* () {
        const entry = path.join(main, '.git', 'worktrees', name);
        yield* write(path.join(entry, 'commondir'), '../..\n');
        yield* write(path.join(entry, 'gitdir'), `${path.join(root, '.git')}\n`);
        return entry;
      });
    const inside = path.join(main, 'nested', 'inside');
    const outside = path.join(base, 'outside');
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
    yield* write(path.join(foreign, '.git', 'config'), '');
    expect(yield* resolve(main, foreign)).toBeUndefined();
    const posing = path.join(base, 'posing');
    const fake = path.join(base, 'fake');
    yield* write(path.join(fake, 'commondir'), `${path.join(main, '.git')}\n`);
    yield* write(path.join(fake, 'gitdir'), `${path.join(posing, '.git')}\n`);
    for (const link of [
      `gitdir: ${path.join(main, '.git')}`,
      `gitdir: ${outsideEntry}`,
      `gitdir: ${fake}`,
      `gitdir: ${outsideEntry}${EffectArray.join(EffectArray.replicate(' ', 9_000), '')}`,
      'not a link',
      '',
    ]) {
      yield* write(path.join(posing, '.git'), link);
      expect(yield* resolve(main, posing)).toBeUndefined();
    }
    // A submodule has its own repository.
    const submodule = path.join(main, 'lib');
    yield* write(path.join(main, '.git', 'modules', 'lib', 'config'), '');
    yield* write(path.join(submodule, '.git'), 'gitdir: ../.git/modules/lib\n');
    expect(yield* resolve(main, submodule)).toBeUndefined();
    expect(yield* resolve(submodule, submodule)).toEqual({isSessionWorktree: true, root: submodule});
    yield* write(path.join(base, 'none', 'a.ts'), '');
    expect(yield* resolve(path.join(base, 'none'), path.join(base, 'none'))).toBeUndefined();
  }).pipe(provideTestLayer(ApplicationLayer)),
);
