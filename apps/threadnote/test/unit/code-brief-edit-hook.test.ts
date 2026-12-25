import {expect, it} from '@effect/vitest';
import {
  CODE_BRIEF_EDIT_HOOK_MILLISECONDS,
  claimEditNotes,
  type CodeBriefEditLookup,
  type CodeBriefHookStatus,
  deliverCodeBriefEdit,
} from '@threadnote/threadnote/context_brief/edit_hook';
import type {MemoryRecord} from '@threadnote/memory/document';
import type {EditNote} from '@threadnote/threadnote/context_brief/edit_note_text';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {Array as EffectArray, Deferred, Effect, Fiber, FileSystem, Option, Path} from 'effect';
import {TestClock} from 'effect/testing';
import * as EffectString from 'effect/String';
import * as EffectRecord from 'effect/Record';
import {resolveEditWorktree} from '../../src/context_brief/edit_worktree.js';
import {openShownNotes} from '../../src/test_runs/store.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const reverted = ['Recent reverts (untrusted evidence):', '- abc 2026-01-01 Revert "feat: fence"'];
const recordOf = (name: string): MemoryRecord => ({
  body: 'Rule.',
  content: '',
  headerTitle: 'MEMORY',
  metadata: {kind: 'durable', sourceAgentClient: 'test', status: 'active', timestamp: '2026-01-01T00:00:00.000Z'},
  uri: `threadnote://${name}`,
});
const found = (status: CodeBriefHookStatus, names: readonly string[], complete = true): CodeBriefEditLookup => ({
  complete,
  notes: EffectArray.map(names, name => ({
    note: {
      address: `threadnote://${name}`,
      lines: [{heading: false, text: 'Rule.'}],
      omitted: false,
      title: name,
    } satisfies EditNote,
    record: recordOf(name),
    storedAddress: `threadnote://${name}`,
  })),
  path: '/a.ts',
  status,
});
const everything = {notes: 'full', reverts: true} as const;
const nothing = {notes: 'none', reverts: false} as const;
const lookups = {
  'no cited memory': [Effect.succeed(found('no-current-link', [])), 'no-current-link', true],
  'a failed memory lookup': [Effect.fail('unavailable'), 'lookup-unavailable', false],
  'a memory lookup that throws': [Effect.die('refused name'), 'lookup-unavailable', false],
  'a memory lookup timeout': [Effect.never, 'timed-out', false],
} as const;

for (const [name, [memory, status, complete]] of EffectRecord.toEntries(lookups)) {
  it.effect(`shows reverts with ${name}, and no text without reverts`, () =>
    Effect.gen(function* () {
      for (const lines of [reverted, []]) {
        const read = yield* Deferred.make<void>();
        const claimed: boolean[] = [];
        const reads = {
          claim: (lookups: readonly CodeBriefEditLookup[]) =>
            Effect.sync(() => {
              claimed.push(...EffectArray.map(lookups, ({complete}) => complete));
              return [everything];
            }),
          histories: Effect.succeed(new Map([['/a.ts', lines]])).pipe(
            Effect.tap(() => Deferred.succeed(read, undefined)),
          ),
          memory: Effect.map(memory, lookup => [lookup]),
          files: [{path: '/a.ts'}],
          tool: 'edit' as const,
        };
        const delivery = yield* deliverCodeBriefEdit(Effect.succeed(reads)).pipe(Effect.forkChild);
        yield* Deferred.await(read);
        yield* TestClock.adjust(CODE_BRIEF_EDIT_HOOK_MILLISECONDS);
        expect(yield* Fiber.join(delivery)).toEqual({
          context: lines.length === 0 ? undefined : EffectArray.join(lines, '\n'),
          notes: [],
          statuses: [status],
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
    expect(yield* Fiber.join(hook)).toEqual({context: undefined, notes: [], statuses: ['timed-out']});
    expect(yield* deliverCodeBriefEdit<never>(Effect.die('refused name'))).toEqual({
      context: undefined,
      notes: [],
      statuses: ['lookup-unavailable'],
    });
  }),
);

const historiesOf = (file: string, history: Option.Option<readonly string[]>) =>
  new Map(Option.isSome(history) ? [[file, history.value]] : []);

const claimHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-edit-claims-'});
  const reader = {sessionId: 'session'};
  return {
    claim: (file: string, lookup: CodeBriefEditLookup, history: Option.Option<readonly string[]> = Option.some([])) =>
      Effect.map(
        claimEditNotes(home, reader, 'edit', [{...lookup, path: file}], historiesOf(file, history)),
        ([parts]) => parts,
      ),
    claimRead: (file: string, lookup: CodeBriefEditLookup) =>
      Effect.map(claimEditNotes(home, reader, 'read', [{...lookup, path: file}], new Map()), ([parts]) => parts),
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

    const some = Option.some(reverted);

    expect(yield* claim('/a.ts', delivered, some)).toEqual(everything);
    expect(yield* claim('/a.ts', delivered, some)).toEqual(nothing);
    expect(yield* claim('/b.ts', delivered)).toEqual({notes: 'pointers', reverts: false});
    // The second note was one line only, so its rule is still new.
    expect(yield* claim('/c.ts', found('delivered', ['second']))).toEqual({notes: 'full', reverts: false});
    // A file without notes is done also.
    expect(yield* claim('/d.ts', found('no-current-link', []), some)).toEqual({notes: 'none', reverts: true});
    expect(yield* claim('/d.ts', delivered, some)).toEqual(nothing);
    expect(yield* claim('/d.ts', found('delivered', ['third'], false), some)).toEqual(nothing);

    for (const _ of [1, 2])
      expect(yield* claimEditNotes(home, undefined, 'edit', [delivered], historiesOf('/a.ts', some))).toEqual([
        everything,
      ]);
    const linked = path.join(home, 'linked');
    yield* fs.makeDirectory(linked);
    yield* fs.symlink(home, path.join(linked, 'test-runs'));
    for (const _ of [1, 2])
      expect(yield* claimEditNotes(linked, reader, 'edit', [delivered], historiesOf('/a.ts', some))).toEqual([
        everything,
      ]);
  }).pipe(provideTestLayer(ApplicationLayer)),
);

it.effect('shows the notes and the reverts of an open file once each', () =>
  Effect.gen(function* () {
    const {claim} = yield* claimHome;
    const old = found('delivered', ['first'], false);
    const some = Option.some(reverted);
    expect(yield* claim('/a.ts', found('no-current-link', [], false), some)).toEqual({notes: 'none', reverts: true});
    expect(yield* claim('/a.ts', old, some)).toEqual({notes: 'full', reverts: false});
    expect(yield* claim('/a.ts', old, some)).toEqual(nothing);
    // The file can have more notes than the one that the agent saw for another file.
    expect(yield* claim('/b.ts', old, some)).toEqual({notes: 'pointers', reverts: true});
    expect(yield* claim('/b.ts', old, some)).toEqual(nothing);
    // Without the Git history, a complete lookup keeps the file open also.
    expect(yield* claim('/b.ts', found('delivered', ['first']), Option.none())).toEqual(nothing);
    // A new best note shows its rule while the file is open.
    expect(yield* claim('/b.ts', found('delivered', ['newer'], false), some)).toEqual({notes: 'full', reverts: false});
    // The first complete lookup shows the notes again, because one of them is new. Then the file is done.
    expect(yield* claim('/a.ts', found('delivered', ['first', 'new']), some)).toEqual({
      notes: 'pointers',
      reverts: false,
    });
    for (const lookup of [old, found('delivered', ['newest'])])
      expect(yield* claim('/a.ts', lookup, some)).toEqual(nothing);

    // A note that could not be read shows once, without its text, and it does not count as the rule of the note.
    const [{note, storedAddress}] = found('delivered', ['unread']).notes;
    const unread = {...old, notes: [{note, record: undefined, storedAddress}]};
    expect(yield* claim('/c.ts', unread)).toEqual({notes: 'full', reverts: false});
    expect(yield* claim('/c.ts', unread)).toEqual(nothing);
    expect(yield* claim('/c.ts', found('delivered', ['unread']))).toEqual({notes: 'full', reverts: false});
    expect(yield* claim('/d.ts', unread)).toEqual({notes: 'pointers', reverts: false});
  }).pipe(provideTestLayer(ApplicationLayer)),
);

it.effect('does not repeat after a read what the file showed, and shows new notes and reverts at an edit', () =>
  Effect.gen(function* () {
    const {claim, claimRead} = yield* claimHome;
    const some = Option.some(reverted);
    const one = found('delivered', ['first']);
    expect(yield* claimRead('/a.ts', one)).toEqual({notes: 'full', reverts: false});
    expect(yield* claimRead('/a.ts', found('delivered', ['newest']))).toEqual(nothing);
    expect(yield* claim('/a.ts', one, some)).toEqual({notes: 'none', reverts: true});
    // A second note that is new since the read shows both lines.
    expect(yield* claimRead('/b.ts', one)).toEqual({notes: 'pointers', reverts: false});
    expect(yield* claim('/b.ts', found('delivered', ['first', 'second']))).toEqual({notes: 'pointers', reverts: false});
    expect(yield* claimRead('/c.ts', found('no-current-link', []))).toEqual(nothing);
    expect(yield* claim('/c.ts', found('delivered', ['third']))).toEqual({notes: 'full', reverts: false});
    // An edit ends the file for reads also.
    expect(yield* claim('/d.ts', found('no-current-link', []))).toEqual(nothing);
    expect(yield* claimRead('/d.ts', found('delivered', ['fourth']))).toEqual(nothing);
  }).pipe(provideTestLayer(ApplicationLayer)),
);

it.effect('marks a file with an unfinished lookup as tried, and still shows its notes later', () =>
  Effect.gen(function* () {
    const {claimRead, home, reader} = yield* claimHome;
    const unfinished = found('lookup-unavailable', [], false);
    const tried = (file: string) =>
      Effect.flatMap(openShownNotes(home, reader, 'read'), shown => shown.has({kind: 'lines', path: file}));
    expect(yield* claimRead('/a.ts', unfinished)).toEqual(nothing);
    expect(yield* tried('/a.ts')).toBe(true);
    const old = found('delivered', ['first'], false);
    expect(yield* claimRead('/a.ts', old)).toEqual({notes: 'full', reverts: false});
    // A later failure does not remove what the file showed.
    expect(yield* claimRead('/a.ts', unfinished)).toEqual(nothing);
    expect(yield* claimRead('/a.ts', old)).toEqual(nothing);
  }).pipe(provideTestLayer(ApplicationLayer)),
);

it.effect('shows ten full notes for reads, then one line, and the full note at an edit', () =>
  Effect.gen(function* () {
    const {claim, claimRead} = yield* claimHome;
    // The report of a finished workflow is always one line, so it does not count.
    const report = found('delivered', ['report']);
    const [entry] = report.notes;
    const reports = {...report, notes: [{...entry, note: {...entry.note, pointerOnly: true as const}}]};
    expect((yield* claimRead('/report.ts', reports)).notes).toBe('pointers');
    expect((yield* claim('/edited.ts', found('delivered', ['edited']))).notes).toBe('full');
    for (const index of EffectArray.range(1, 10))
      expect((yield* claimRead(`/${index}.ts`, found('delivered', [`note-${index}`]))).notes).toBe('full');
    const last = found('delivered', ['last']);
    expect((yield* claimRead('/last.ts', last)).notes).toBe('pointers');
    expect((yield* claim('/last.ts', last)).notes).toBe('full');
  }).pipe(provideTestLayer(ApplicationLayer)),
);

it.effect('prints the claimed parts, reports the lookup, and reads the Git history only for an edit', () =>
  Effect.gen(function* () {
    const text = EffectArray.join(reverted, '\n');
    const incomplete = found('delivered', ['first'], false);
    const failed = found('lookup-unavailable', [], false);
    let histories = 0;
    for (const [tool, lookup, claimed, context, status] of [
      ['edit', incomplete, {notes: 'none', reverts: true}, text, 'delivered'],
      ['edit', incomplete, nothing, undefined, 'already-shown'],
      ['edit', found('no-current-link', []), nothing, undefined, 'already-shown'],
      ['edit', failed, nothing, undefined, 'lookup-unavailable'],
      ['read', incomplete, nothing, undefined, 'already-shown'],
      ['read', found('no-current-link', []), everything, undefined, 'no-current-link'],
    ] as const) {
      const delivery = yield* deliverCodeBriefEdit(
        Effect.succeed({
          claim: () => Effect.succeed([claimed]),
          histories: Effect.sync(() => {
            histories += 1;
            return new Map([['/a.ts', reverted]]);
          }),
          memory: Effect.succeed([lookup]),
          files: [{path: '/a.ts'}],
          tool,
        }),
      );
      expect(delivery).toEqual({context, notes: [], statuses: [status]});
    }
    expect(histories).toBe(4);
  }),
);

it.effect('keeps the reverts of each file of a patch apart, and a file without its history open', () =>
  Effect.gen(function* () {
    const {home, reader} = yield* claimHome;
    const patched = EffectArray.map(['/a.ts', '/b.ts'], path => ({...found('no-current-link', []), path}));
    const claim = (histories: ReadonlyMap<string, readonly string[]>) =>
      deliverCodeBriefEdit(
        Effect.succeed({
          claim: (lookups: readonly CodeBriefEditLookup[], read: ReadonlyMap<string, readonly string[]>) =>
            claimEditNotes(home, reader, 'edit', lookups, read),
          files: patched,
          histories: Effect.succeed(histories),
          memory: Effect.succeed(patched),
          tool: 'edit' as const,
        }),
      );
    const [header, line] = reverted;
    expect((yield* claim(new Map([['/a.ts', [header, `${line} of a`]]]))).context).toBe(`${header}\n${line} of a`);
    const both = new Map([
      ['/a.ts', [header, `${line} of a`]],
      ['/b.ts', [header, `${line} of b`]],
    ]);
    expect((yield* claim(both)).context).toBe(`${header}\n${line} of b`);
    expect((yield* claim(both)).context).toBeUndefined();
  }).pipe(provideTestLayer(ApplicationLayer)),
);

it.effect('gives the notes that the text shows, and not one that has no room or could not be read', () =>
  Effect.gen(function* () {
    const [shown, unread] = found('delivered', ['shown', 'unread']).notes;
    const [large] = found('delivered', ['large']).notes;
    const long = {...large, note: {...large.note, title: EffectString.repeat(2_000)('x')}};
    for (const other of [long, {...unread, record: undefined}]) {
      const delivery = yield* deliverCodeBriefEdit(
        Effect.succeed({
          claim: () => Effect.succeed([everything]),
          histories: Effect.succeed(new Map()),
          memory: Effect.succeed([{...found('delivered', []), notes: [shown, other]}]),
          files: [{path: '/a.ts'}],
          tool: 'edit' as const,
        }),
      );
      expect(delivery.notes).toEqual([shown.record]);
      expect(delivery.context).toContain(shown.note.address);
    }
  }),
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

    // The common directory of a profile cannot have a backslash in its name, but a worktree can.
    const odd = path.join(base, 'back\\slash');
    yield* write(path.join(odd, '.git'), `gitdir: ${yield* register('odd', odd)}\n`);
    expect(yield* resolve(main, odd)).toEqual({isSessionWorktree: false, root: odd});
    const oddMain = path.join(base, 'main\\copy');
    yield* repository(oddMain);
    expect(yield* resolve(main, oddMain)).toBeUndefined();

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
