import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Deferred, Effect, Fiber, FileSystem, Ref} from 'effect';
import {TestClock} from 'effect/testing';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {describe, expect, it} from 'vitest';
import {formatMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {localUserMemoriesRoot} from '../../src/memory/migrations.js';
import {pointerTitle, recordIsOnBranch, selectProjectMemoryPointers} from '../../src/memory/project_pointers.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const BRANCH = 'f/pointer-work';

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'project-pointers-home-'});
  const repository = `${yield* fs.makeTempDirectoryScoped({prefix: 'project-pointers-repo-'})}/pointer-repo`;
  yield* fs.makeDirectory(repository, {recursive: true});
  const git = (...args: string[]) => runBinaryCommandEffect('git', ['-C', repository, ...args]);
  expect((yield* git('init', '--quiet', '-b', BRANCH)).exitCode).toBe(0);
  expect(
    (yield* git(
      '-c',
      'user.email=t@example.test',
      '-c',
      'user.name=t',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'x',
    )).exitCode,
  ).toBe(0);
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: `${home}/manifest.yaml`,
    user: 'tester',
  };
  const root = yield* localUserMemoriesRoot(config);
  const kindOf = (directory: string) =>
    Effect2.pipe(directory, EffectString.startsWith('handoffs'))
      ? 'handoff'
      : Effect2.pipe(directory, EffectString.startsWith('incidents'))
        ? 'incident'
        : 'durable';
  const write = (
    directory: string,
    name: string,
    metadata: Partial<MemoryMetadata> & {readonly timestamp: string},
    body: string,
  ) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(`${root}/${directory}`, {recursive: true});
      yield* fs.writeFileString(
        `${root}/${directory}/${name}.md`,
        formatMemoryDocument(
          kindOf(directory) === 'handoff' ? 'HANDOFF' : 'MEMORY',
          {
            kind: kindOf(directory),
            project: 'pointer-repo',
            sourceAgentClient: 'test',
            status: 'active',
            topic: name,
            ...metadata,
          },
          body,
        ),
      );
    });
  return {config, fs, git, repository, root, write};
});

describe('recordIsOnBranch', () => {
  const on = (body: string, topic?: string) => recordIsOnBranch({body, metadata: {topic}}, 'f/a');

  it('accepts the exact branch in the forms that handoffs use', () => {
    for (const body of [
      'branch: f/a',
      '**Branch:** f/a',
      '- Branch `f/a`, worktree x',
      'Branch f/a is pushed.',
      'State: branch f/a, HEAD abc',
      'Current branch: f/a',
      'Work on branch "f/a".',
      'Notes\nrepo: x\nBranch f/a-2 was dropped. Branch f/a.',
    ])
      expect(on(body), body).toBe(true);
    expect(on('nothing here', 'f/a')).toBe(true);
  });

  it('rejects other branches and mentions that are not the branch of the handoff', () => {
    for (const body of ['branch: f/a+x', 'Branch f/a-2 is pushed.', 'Merged into branch f/a.', 'the branch f/a', 'f/a'])
      expect(on(body), body).toBe(false);
  });
});

describe('pointerTitle', () => {
  const title = (body: string) =>
    pointerTitle(
      {
        body,
        content: body,
        headerTitle: 'HANDOFF',
        metadata: {kind: 'handoff', sourceAgentClient: 'cli', status: 'active', timestamp: '', topic: 'f/retry'},
        uri: 'threadnote://user/tester/memories/handoffs/active/repo/f-retry.md',
      },
      'handoff',
    );

  it('uses the topic for the text that `threadnote handoff` writes without a task', () => {
    const generated = 'repo: r\nbranch: f/retry\ntask: unspecified\n\nfiles_touched:\n- none';
    expect(title(generated)).toBe('f/retry');
    expect(title(EffectString.replace('unspecified', 'Fix the retry')(generated))).toBe('Fix the retry');
    expect(title('task: unspecified\n\nThe retry works.')).toBe('The retry works.');
  });
});

describe('selectProjectMemoryPointers', () => {
  effectIt.effect('lists stored project memories without any query words, and only those of the project', () =>
    Effect.gen(function* () {
      const {config, fs, repository, write} = yield* setup;
      yield* write(
        'durable/projects/pointer-repo',
        'earlier-session',
        {timestamp: '2026-01-02T00:00:00.000Z'},
        '# Suspense hydration\n\nKeep the fallback until the dependency resolves.',
      );
      yield* fs.writeFileString(
        config.manifestPath,
        'version: 1\nprojects:\n  - name: agent-memory\n    path: /nonexistent/elsewhere\n    uri: threadnote://resources/repos/agent-memory\n    seed: []\n',
      );
      yield* write(
        'durable/projects/pointer-repo',
        // The test clock starts at the epoch, so the end of validity is before it.
        'expired',
        {timestamp: '2026-01-03T00:00:00.000Z', validTo: '1969-12-31T00:00:00.000Z'},
        'Expired note.',
      );
      yield* write(
        'durable/projects/pointer-repo',
        'not-yet-valid',
        {timestamp: '2026-01-03T00:00:00.000Z', validFrom: '2100-01-01T00:00:00.000Z'},
        'Future note.',
      );
      yield* write(
        'durable/projects/other-repo',
        'foreign',
        {project: 'other-repo', timestamp: '2026-01-03T00:00:00.000Z'},
        'Other project.',
      );
      yield* write(
        'durable/projects/pointer-repo',
        'mislabeled',
        {project: 'other-repo', timestamp: '2026-01-03T00:00:00.000Z'},
        'Header project outside the boundary.',
      );
      yield* write(
        'handoffs/active/pointer-repo',
        'old-handoff',
        {status: 'archived', timestamp: '2026-01-04T00:00:00.000Z'},
        'task: archived work',
      );
      const selection = yield* selectProjectMemoryPointers(config, {callerCwd: repository});
      expect(selection?.project).toBe('pointer-repo');
      expect(selection?.pointers).toEqual([
        {
          kind: 'durable',
          title: 'Suspense hydration',
          uri: 'threadnote://user/tester/memories/durable/projects/pointer-repo/earlier-session.md',
        },
      ]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('lists a note when the names of the project and the topic start with a dot', () =>
    Effect.gen(function* () {
      const {config, repository, write} = yield* setup;
      const remote = ['remote', 'add', 'origin', 'https://example.test/owner/.dotfiles.git'];
      expect((yield* runBinaryCommandEffect('git', ['-C', repository, ...remote])).exitCode).toBe(0);
      const metadata = {project: '.dotfiles', timestamp: '2026-01-02T00:00:00.000Z'};
      yield* write('durable/projects/.dotfiles', '.env-setup', metadata, 'Run the setup script.');
      yield* write('durable/projects/.dotfiles', '.overview', metadata, 'Summary of the folder.');
      const selection = yield* selectProjectMemoryPointers(config, {callerCwd: repository});
      expect(EffectArray.map(selection?.pointers ?? [], pointer => pointer.uri)).toEqual([
        'threadnote://user/tester/memories/durable/projects/.dotfiles/.env-setup.md',
      ]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('puts handoffs of the current branch first, then the newest durable memories', () =>
    Effect.gen(function* () {
      const {config, repository, write} = yield* setup;
      const handoff = (name: string, bodyLine: string, timestamp: string) =>
        write(
          'handoffs/active/pointer-repo',
          name,
          {timestamp},
          `repo: pointer-repo\n${bodyLine}\ntask: work of ${name}\n`,
        );
      yield* handoff('on-branch', `branch: ${BRANCH}`, '2026-02-01T00:00:00.000Z');
      yield* handoff('bold-branch', `**Branch:** ${BRANCH}`, '2026-02-02T00:00:00.000Z');
      yield* handoff('plus-branch', `branch: ${BRANCH}+x`, '2026-02-09T00:00:00.000Z');
      yield* handoff('merged-branch', `Merged into branch ${BRANCH}.`, '2026-02-10T00:00:00.000Z');
      yield* write(
        'durable/projects/pointer-repo',
        'durable-old',
        {timestamp: '2026-01-01T00:00:00.000Z'},
        'Old durable note.',
      );
      yield* write(
        'durable/projects/pointer-repo',
        'durable-new',
        {timestamp: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-06T00:00:00.000Z'},
        'New durable note.',
      );
      const selection = yield* selectProjectMemoryPointers(config, {callerCwd: repository});
      expect(EffectArray.map(selection?.pointers ?? [], pointer => `${pointer.kind}:${pointer.title}`)).toEqual([
        'handoff:work of bold-branch',
        'handoff:work of on-branch',
        'durable:New durable note.',
        'durable:Old durable note.',
        'handoff:work of merged-branch',
        'handoff:work of plus-branch',
      ]);
      expect(selection?.available).toBe(6);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'puts the handoff that a save recorded for the checkout first, on each branch and without a branch',
    () =>
      Effect.gen(function* () {
        const {config, git, repository, write} = yield* setup;
        for (const day of [1, 2, 3])
          yield* write(
            'durable/projects/pointer-repo',
            `rule-${day}`,
            {timestamp: `2026-03-0${day}T00:00:00.000Z`},
            `Rule ${day}.`,
          );
        const handoff = (name: string, sourceBranch: string | undefined, timestamp: string, line = '') =>
          write('handoffs/active/pointer-repo', name, {sourceBranch, timestamp}, `task: work of ${name}\n${line}`);
        yield* handoff('branch-older', BRANCH, '2026-02-01T00:00:00.000Z');
        yield* handoff('branch-newer', BRANCH, '2026-02-02T00:00:00.000Z');
        yield* handoff('on-main', 'main', '2026-02-03T00:00:00.000Z');
        yield* handoff('no-branch', undefined, '2026-01-01T00:00:00.000Z', 'branch: unknown');
        // An older handoff names its branch only in the text. The recorded branch wins over the text.
        yield* handoff('older-format', undefined, '2026-02-04T00:00:00.000Z', '- **Branch:** f/legacy');
        yield* handoff('of-another', 'f/other', '2026-02-05T00:00:00.000Z', `State: rebased on branch ${BRANCH}`);
        const first = selectProjectMemoryPointers(config, {callerCwd: repository, limit: 3}).pipe(
          Effect.map(selection => {
            expect(selection?.handoffs?.[0]).toMatchObject({isCurrent: true, uri: selection?.pointers[0]?.uri});
            return EffectArray.map(selection?.pointers ?? [], pointer => pointer.title);
          }),
        );
        expect(yield* first).toEqual(['work of branch-newer', 'work of branch-older', 'Rule 3.']);
        expect((yield* git('switch', '--quiet', '-c', 'main')).exitCode).toBe(0);
        expect(yield* first).toEqual(['work of on-main', 'Rule 3.', 'Rule 2.']);
        expect((yield* git('switch', '--quiet', '--detach')).exitCode).toBe(0);
        expect(yield* first).toEqual(['work of no-branch', 'Rule 3.', 'Rule 2.']);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('skips generated workflow records and one broken file, and lists user notes before a closeout', () =>
    Effect.gen(function* () {
      const {config, fs, repository, root, write} = yield* setup;
      yield* write(
        'durable/projects/pointer-repo',
        'user-note',
        {timestamp: '2026-01-01T00:00:00.000Z'},
        'A note that stays listed.',
      );
      yield* write(
        'durable/projects/pointer-repo',
        'workflow-save-state',
        {timestamp: '2026-01-03T00:00:00.000Z'},
        'A user note named like a workflow.',
      );
      yield* write(
        'durable/projects/pointer-repo',
        'workflow-approval-plan',
        {sourceAgentClient: 'claude-code', timestamp: '2026-01-02T00:00:00.000Z'},
        'Another user note named like a workflow.',
      );
      for (const name of ['workflow-a-source', 'workflow-a-state'])
        yield* write(
          'durable/projects/pointer-repo',
          name,
          {sourceAgentClient: 'threadnote', timestamp: '2026-03-01T00:00:00.000Z'},
          'Generated workflow record.',
        );
      yield* write(
        'durable/projects/pointer-repo',
        'workflow-a-implemented-architecture',
        {
          sourceAgentClient: 'threadnote',
          sourceSessionId: 'native-v1-task-1',
          timestamp: '2026-03-02T00:00:00.000Z',
        },
        'Closeout with real text.',
      );
      yield* fs.writeFileString(`${root}/durable/projects/pointer-repo/broken.md`, 'not a memory document');
      const selection = yield* selectProjectMemoryPointers(config, {callerCwd: repository});
      expect(EffectArray.map(selection?.pointers ?? [], pointer => pointer.title)).toEqual([
        'A user note named like a workflow.',
        'Another user note named like a workflow.',
        'A note that stays listed.',
        'Closeout with real text.',
      ]);
      expect(selection?.available).toBe(4);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('builds encoded one-line addresses and redacts secrets in titles', () =>
    Effect.gen(function* () {
      const {config, fs, repository, root, write} = yield* setup;
      const directory = `${root}/durable/projects/pointer-repo`;
      yield* write(
        'durable/projects/pointer-repo',
        'with space',
        {timestamp: '2026-01-01T00:00:00.000Z'},
        'password: hunter2value',
      );
      yield* write(
        'durable/projects/pointer-repo',
        'split-token',
        {timestamp: '2026-01-02T00:00:00.000Z'},
        'Token ghp_abcde\u200Bfghijklmnopqrstuvwxyz here',
      );
      yield* write(
        'durable/projects/pointer-repo',
        'cut-key',
        {timestamp: '2026-01-02T00:00:00.000Z'},
        'made-up\n-----END PRIVATE KEY-----',
      );
      yield* fs.writeFileString(
        `${directory}/line\n# Heading.md`,
        formatMemoryDocument(
          'MEMORY',
          {
            kind: 'durable',
            project: 'pointer-repo',
            sourceAgentClient: 'test',
            status: 'active',
            timestamp: '2026-01-03T00:00:00.000Z',
          },
          'Newline name.',
        ),
      );
      const selection = yield* selectProjectMemoryPointers(config, {callerCwd: repository});
      const pointers = selection?.pointers ?? [];
      expect(EffectArray.some(pointers, pointer => /\s/u.test(pointer.uri))).toBe(false);
      expect(EffectArray.map(pointers, pointer => pointer.uri)).toContain(
        'threadnote://user/tester/memories/durable/projects/pointer-repo/with%20space.md',
      );
      const titles = EffectArray.join(
        EffectArray.map(pointers, pointer => pointer.title),
        '\n',
      );
      expect(titles).not.toContain('hunter2value');
      expect(titles).not.toContain('fghijklmnop');
      expect(titles).toContain('<secret>');
      expect(titles).not.toContain('made-up');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('leaves out replaced memories, also after the memory that replaced them is archived', () =>
    Effect.gen(function* () {
      const {config, fs, repository, root, write} = yield* setup;
      const id = (number: number) => `tn_${EffectString.padStart(32, '0')(String(number))}`;
      const note = (directory: string, name: string, number: number, more: Partial<MemoryMetadata> = {}) =>
        write(
          directory,
          name,
          {memoryId: id(number), schemaVersion: 10, timestamp: `1969-01-01T00:${number}:00.000Z`, ...more},
          `Text of ${name}.`,
        );
      const replaces = (...numbers: readonly number[]) => ({
        relations: EffectArray.map(numbers, number => ({
          type: 'supersedes' as const,
          uri: `threadnote://memory/${id(number)}`,
        })),
      });
      const durable = 'durable/projects/pointer-repo';
      const handoffs = 'handoffs/active/pointer-repo';
      // The replaced memories are the newest ones, and more than one question to the index holds.
      const old = EffectArray.range(20, 55);
      yield* note(durable, 'other', 10);
      yield* note(durable, 'new', 11, replaces(...old));
      for (const number of old) yield* note(durable, `old-${number}`, number);
      yield* note(handoffs, 'handoff-new', 12, {...replaces(13), sourceBranch: BRANCH});
      yield* note(handoffs, 'handoff-old', 13, {sourceBranch: BRANCH});
      const listed = (limit: number) =>
        selectProjectMemoryPointers(config, {callerCwd: repository, limit}).pipe(
          Effect.map(selection => ({
            available: selection?.available,
            handoffs: selection?.handoffs?.length,
            titles: EffectArray.map(selection?.pointers ?? [], pointer => pointer.title),
          })),
        );
      // Only the index knows which memory is replaced. Without an index the list appears, and it asks for no build.
      expect((yield* listed(3)).titles).toContain('Text of old-55.');
      expect(yield* fs.exists(`${config.agentContextHome}/recall`)).toBe(false);
      yield* loadRecallIndexData(config, {forceRefresh: true, includeInactive: false});
      const current = {
        available: 3,
        handoffs: 1,
        titles: ['Text of handoff-new.', 'Text of new.', 'Text of other.'],
      };
      expect(yield* listed(3)).toEqual(current);
      // One more than the limit is enough to know that more memories are stored.
      expect(yield* listed(1)).toEqual({...current, available: 2, titles: ['Text of handoff-new.']});
      // A read of the index that does not end stops at the time limit. Then the list appears without the check.
      const reads = yield* Ref.make(0);
      // Stops at the read with the number `last`; 0 stops at none and only counts the reads.
      const stuckAt = (last: number, limit: number) =>
        Effect.gen(function* () {
          const waits = yield* Deferred.make<void>();
          yield* Ref.set(reads, 0);
          const stuck = yield* listed(limit).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              exists: file =>
                EffectString.includes('/indexes/lexical/')(file)
                  ? Ref.updateAndGet(reads, count => count + 1).pipe(
                      Effect.flatMap(count =>
                        count === last
                          ? Deferred.succeed(waits, undefined).pipe(Effect.andThen(Effect.never))
                          : fs.exists(file),
                      ),
                    )
                  : fs.exists(file),
            }),
            Effect.forkChild,
          );
          if (last > 0) {
            yield* Deferred.await(waits);
            yield* TestClock.adjust(300);
          }
          return (yield* Fiber.join(stuck)).titles;
        });
      expect(yield* stuckAt(1, 3)).toEqual(['Text of handoff-old.', 'Text of handoff-new.', 'Text of old-55.']);
      // A memory that an earlier question found stays out, when only the last question does not end.
      expect(yield* stuckAt(0, 20)).toEqual(current.titles);
      const partly = yield* stuckAt(yield* Ref.get(reads), 20);
      expect(partly).toContain('Text of old-20.');
      expect(partly).not.toContain('Text of old-55.');
      expect(partly).not.toContain('Text of handoff-old.');

      yield* fs.remove(`${root}/${durable}/new.md`);
      yield* note('durable/archived/pointer-repo', 'new', 11, {
        ...replaces(...old),
        archivedFrom: `threadnote://user/tester/memories/${durable}/new.md`,
        status: 'archived',
        timestamp: '1969-02-01T00:00:00.000Z',
      });
      yield* loadRecallIndexData(config, {forceRefresh: true, includeInactive: false});
      expect((yield* listed(3)).titles).toEqual(['Text of handoff-new.', 'Text of other.']);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('returns nothing for a directory outside a repository', () =>
    Effect.gen(function* () {
      const {config, fs} = yield* setup;
      const outside = yield* fs.makeTempDirectoryScoped({prefix: 'project-pointers-outside-'});
      expect(yield* selectProjectMemoryPointers(config, {callerCwd: outside})).toBeUndefined();
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
