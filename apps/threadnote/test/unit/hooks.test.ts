import {Array as EffectArray} from 'effect';
import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {it as effectIt} from '@effect/vitest';
import {BunFileSystem, BunPath} from '@effect/platform-bun';
import {Effect as EffectCore, FileSystem, Layer, Path} from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {
  SESSION_START_OUTPUT_MAXIMUM_BYTES,
  SESSION_START_RECALL_QUEUE_MAXIMUM_BYTES,
  renderSessionStartOutput,
  renderSessionStartRecallQueue,
  renderSessionStartUpdateBanner,
  repairCodexAndCursorHooks,
  runHooksInstall,
  threadnoteHooksAreCurrent,
  withThreadnoteHooks,
} from '@threadnote/threadnote/hooks';
import {codexHooksAreCurrent, withCodexHooks} from '@threadnote/threadnote/codex/hooks';
import {cursorHooksAreCurrent, withCursorHooks} from '@threadnote/threadnote/cursor/hooks';
import {isJsonObject, type JsonObject} from '@threadnote/platform/json';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

describe('session-start recall queue', () => {
  it('renders only actionable unread pointers and removes ranking diagnostics', () => {
    const output = EffectArray.join(
      [
        'Recall scope: threadnote://user/me/memories/handoffs/active/threadnote',
        'Recall confidence: medium (0.62) — useful match',
        '1. memory · rank 0.71 · score 0.83 · threadnote://user/me/memories/handoffs/active/threadnote/current.md',
        '   why: exact_term_match +0.16; lifecycle +0.05',
        '   warning: lexical-only result',
        '2. resource · rank 0.64 · threadnote://resources/repos/threadnote/AGENTS.md',
        '(+9 more — refine the query or read a URI above)',
      ],
      '\n',
    );

    const rendered = renderSessionStartRecallQueue('threadnote', output);

    expect(rendered).toContain('## Threadnote — unread context queue for threadnote');
    expect(rendered).toContain('- [unread] threadnote://user/me/memories/handoffs/active/threadnote/current.md');
    expect(rendered).toContain('- [unread] threadnote://resources/repos/threadnote/AGENTS.md');
    expect(rendered).toContain('Required next action: call `read_context`');
    expect(rendered).toContain('not evidence until read');
    expect(rendered).not.toContain('Recall confidence');
    expect(rendered).not.toContain('rank 0.71');
    expect(rendered).not.toContain('why:');
    expect(rendered).not.toContain('warning:');
    expect(rendered).not.toContain('Recall scope:');
  });

  it('deduplicates pointers, keeps the first three, and preserves rank order', () => {
    const line = (rank: number, uri: string) => `${rank}. memory · rank 0.70 · ${uri}`;
    const uris = Array.from({length: 6}, (_, index) => `threadnote://resources/repos/p/${index}.md`);
    const rendered = renderSessionStartRecallQueue(
      'p',
      EffectArray.join(
        [line(1, uris[0]), line(2, uris[0]), ...EffectArray.map(uris.slice(1), (uri, index) => line(index + 3, uri))],
        '\n',
      ),
    );

    expect(
      Effect.pipe(
        rendered,
        EffectString.match(/\[unread\]/g),
        Effect.Option.getOrElse(() => null),
      ),
    ).toHaveLength(3);
    expect(
      Effect.pipe(
        rendered,
        EffectString.indexOf(uris[0]),
        Effect.Option.getOrElse(() => -1),
      ),
    ).toBeLessThan(
      Effect.pipe(
        rendered,
        EffectString.indexOf(uris[1]),
        Effect.Option.getOrElse(() => -1),
      ),
    );
    expect(rendered).not.toContain(uris[4]);
  });

  it('does not tell the agent to read when recall returned no pointers', () => {
    const rendered = renderSessionStartRecallQueue('empty', 'Recall confidence: no answer (0.00)');

    expect(rendered).toContain('No unread context pointers were recalled');
    expect(rendered).toContain('there is no recalled memory to treat as context');
    expect(rendered).not.toContain('Required next action: call `read_context`');
  });

  it('keeps the first bounded operational warning and does not report a clean no-answer after failed sync', () => {
    const output = EffectArray.join(
      [
        'Auto-sync warning: shared repository refresh failed; cached memory may be stale.',
        'Auto-sync warning: Obsidian source refresh failed: source is temporarily unavailable.',
        'Local AI recall warning: semantic retrieval failed (RecallIndexUnavailable); deterministic lexical recall continued.',
        'Recall index warning: the lexical generation is stale; retry after maintenance.',
        '   warning: lexical-only result; no semantic corroboration',
        'Recall confidence: no answer (0.00)',
      ],
      '\n',
    );

    const rendered = renderSessionStartRecallQueue('degraded', output);

    expect(rendered).toContain('No unread context pointers were returned, but recall ran in degraded mode.');
    expect(rendered).toContain('Auto-sync warning: shared repository refresh failed');
    expect(rendered).not.toContain('Obsidian source refresh failed');
    expect(rendered).toContain('retry recall when healthy');
    expect(rendered).toContain('Required next action: continue with repository evidence');
    expect(rendered).toContain('an empty queue is not proof that no memory exists');
    expect(rendered).not.toContain('there is no recalled memory to treat as context');
    expect(rendered).not.toContain('lexical-only result');
    expect(rendered).not.toContain('Recall confidence');
  });

  it('preserves first-seen order while bounding arbitrary queues', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({max: 20, min: 0}), {maxLength: 40}), ids => {
        const uriFor = (id: number) => `threadnote://resources/repos/p/${id}.md`;
        const output = EffectArray.join(
          EffectArray.map(ids, (id, index) => `${index + 1}. memory · rank 0.70 · ${uriFor(id)}`),
          '\n',
        );
        const rendered = renderSessionStartRecallQueue('p', output);
        const emitted = EffectArray.map(
          [...Effect.pipe(rendered, EffectString.matchAll(/^- \[unread\] (threadnote:\/\/\S+)$/gm))],
          match => match[1],
        );
        const expected = EffectArray.map([...new Set(ids)].slice(0, 3), uriFor);

        expect(emitted).toEqual(expected);
      }),
      {numRuns: 100},
    );
  });

  it('deduplicates, truncates, and bounds arbitrary operational warning streams', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({max: 12, min: 0}), {maxLength: 30}), ids => {
        const warningFor = (id: number) =>
          `Auto-sync warning: source-${id} ${Effect.pipe('detail', EffectString.repeat(80))}`;
        const output = EffectArray.join(EffectArray.map(ids, warningFor), '\n');
        const rendered = renderSessionStartRecallQueue('p', output);
        const emitted = EffectArray.map(
          [...Effect.pipe(rendered, EffectString.matchAll(/^(Auto-sync warning:.*)$/gm))],
          match => match[1],
        );
        const expectedIds = [...new Set(ids)].slice(0, 1);

        expect(emitted).toHaveLength(expectedIds.length);
        expect(EffectArray.map(emitted, warning => Number(/source-(\d+)/.exec(warning)?.[1]))).toEqual(expectedIds);
        expect(EffectArray.every(emitted, warning => new TextEncoder().encode(warning).byteLength <= 200)).toBe(true);
        expect(EffectArray.every(emitted, warning => Effect.pipe(warning, EffectString.endsWith('…')))).toBe(true);
      }),
      {numRuns: 100},
    );
  });
});

describe('session-start output budget', () => {
  const utf8 = (text: string) => new TextEncoder().encode(text).byteLength;
  const repeat = (text: string, count: number) => Effect.pipe(text, EffectString.repeat(count));

  it('keeps the worst-case banner and queue within the SessionStart budget without breaking characters', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer({max: 600, min: 1}), fc.constantFrom('x', 'é', '中', '😀')), {
          maxLength: 6,
          minLength: 1,
        }),
        fc.string({maxLength: 400, unit: 'binary'}),
        fc.string({maxLength: 300, unit: 'binary'}),
        (uriShapes, warningDetail, project) => {
          const output = EffectArray.join(
            [
              `Recall warning: ${warningDetail}${repeat('😀', 100)}`,
              ...EffectArray.map(
                uriShapes,
                ([length, character], index) =>
                  `${index + 1}. memory · rank 0.70 · threadnote://user/me/memories/${index}/${repeat(character, length)}.md`,
              ),
            ],
            '\n',
          );
          const queue = renderSessionStartRecallQueue(project, output);
          const printed = `${renderSessionStartOutput({
            banner: renderSessionStartUpdateBanner(repeat('9', 80), repeat('中', 80)),
            queue,
          })}\n`;

          expect(utf8(queue)).toBeLessThanOrEqual(SESSION_START_RECALL_QUEUE_MAXIMUM_BYTES);
          expect(utf8(printed)).toBeLessThanOrEqual(SESSION_START_OUTPUT_MAXIMUM_BYTES);
          expect(new TextDecoder('utf-8', {fatal: true}).decode(new TextEncoder().encode(printed))).toBe(printed);
        },
      ),
      {numRuns: 100},
    );
  });

  it('bounds an oversized queue in the printed output without breaking characters', () => {
    const printed = renderSessionStartOutput({banner: 'banner\n', queue: repeat('中😀', 400)});

    expect(utf8(printed)).toBeLessThanOrEqual(SESSION_START_OUTPUT_MAXIMUM_BYTES - 1);
    expect(new TextDecoder('utf-8', {fatal: true}).decode(new TextEncoder().encode(printed))).toBe(printed);
    expect(Effect.pipe(printed, EffectString.endsWith('…'))).toBe(true);
  });

  it('asks for recall_context instead of read_context when no pointer fits', () => {
    const rendered = renderSessionStartRecallQueue(
      'p',
      `1. memory · rank 0.70 · threadnote://user/me/memories/${repeat('x', 2_000)}.md`,
    );

    expect(rendered).toContain('too long to list here');
    expect(rendered).toContain('Required next action: call `recall_context`');
    expect(rendered).not.toContain('[unread]');
    expect(rendered).not.toContain('URI above');
  });
});

describe('Claude code-brief hook install', () => {
  it('adds one selective pre-edit hook and preserves unrelated hooks across reinstall', () => {
    const input = {hooks: {PreToolUse: [{matcher: 'Bash', hooks: [{type: 'command', command: 'other'}]}]}};
    const installed = withThreadnoteHooks(input);
    const installedHooks = installed.hooks;
    if (!isJsonObject(installedHooks)) throw new Error('Expected installed hook settings.');
    expect(withThreadnoteHooks(installed)).toEqual(installed);
    expect(threadnoteHooksAreCurrent(installed)).toBe(true);
    expect(threadnoteHooksAreCurrent({hooks: {PreToolUse: installedHooks.PreToolUse}})).toBe(false);
    expect(installed).toMatchObject({
      hooks: {
        PreToolUse: [
          input.hooks.PreToolUse[0],
          {matcher: 'Edit|Write', hooks: [{type: 'command', command: 'threadnote code-brief-hook'}]},
        ],
      },
    });
  });
});

effectIt.layer(Layer.mergeAll(BunFileSystem.layer, BunPath.layer, TestSystemInfoLayer, cryptoLayer))(it => {
  it.effect(
    'installs PostToolUse/PostToolUseFailure Bash capture and Stop, migrates SessionStart and removes only its own',
    () =>
      EffectCore.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-claude-hooks-'});
        const settingsPath = path.join(home, '.claude', 'settings.json');
        const system = SystemInfo.of({...(yield* SystemInfo), homeDirectory: home, environment: () => ({})});
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: path.join(home, '.threadnote'),
          agentId: 'threadnote',
          manifestPath: path.join(home, 'manifest.yaml'),
          user: 'tester',
        };
        const other = {matcher: 'Bash', hooks: [{type: 'command', command: 'other-post'}]};
        const ownStop = {hooks: [{type: 'command', command: 'say done', timeout: 3}]};
        const original = {hooks: {PostToolUse: [other], Stop: [ownStop]}};
        const previous = {
          _threadnote: 'managed',
          matcher: '',
          hooks: [{type: 'command', command: 'threadnote session-start-hook'}],
        };
        const bareTestRunEntry = {
          _threadnote: 'managed',
          matcher: 'Bash',
          hooks: [{type: 'command', command: 'threadnote test-run-hook'}],
        };
        const oldStop = {_threadnote: 'managed', matcher: '', hooks: [{type: 'command', command: 'threadnote old'}]};
        const stale = {
          hooks: {
            ...original.hooks,
            PostToolUseFailure: [bareTestRunEntry],
            SessionStart: [previous],
            Stop: [oldStop, ownStop],
          },
        };
        const current = withThreadnoteHooks(stale);
        if (!isJsonObject(current.hooks)) throw new Error('Expected installed hook settings.');
        expect(threadnoteHooksAreCurrent(current)).toBe(true);
        expect(
          threadnoteHooksAreCurrent({...current, hooks: {...current.hooks, PostToolUseFailure: [bareTestRunEntry]}}),
        ).toBe(false);
        const stopEntry = {
          _threadnote: 'managed',
          matcher: '',
          hooks: [
            {
              type: 'command',
              command: `out=$(threadnote prefinish-hook 2>/dev/null) && printf '%s' "$out" || true`,
              timeout: 12,
            },
          ],
        };
        const withoutTimeout = {...stopEntry, hooks: [{type: 'command', command: stopEntry.hooks[0].command}]};
        expect(
          threadnoteHooksAreCurrent({...current, hooks: {...current.hooks, Stop: [ownStop, withoutTimeout]}}),
        ).toBe(false);
        yield* fs.makeDirectory(path.dirname(settingsPath), {recursive: true});
        yield* fs.writeFileString(settingsPath, JSON.stringify(stale));
        const install = (remove: boolean) =>
          captureConsole(
            runHooksInstall(config, 'claude', {apply: true, remove, setupLockHeld: true}).pipe(
              EffectCore.provideService(SystemInfo, system),
            ),
          );
        const read = EffectCore.map(fs.readFileString(settingsPath), (raw): unknown => JSON.parse(raw));
        const testRunEntry = {
          _threadnote: 'managed',
          matcher: 'Bash',
          hooks: [{type: 'command', command: 'threadnote test-run-hook >/dev/null 2>&1 || true'}],
        };

        yield* install(false);
        const installed = yield* read;
        expect(installed).toMatchObject({
          hooks: {
            PostToolUse: [other, testRunEntry],
            PostToolUseFailure: [testRunEntry],
            SessionStart: [{hooks: [{type: 'command', command: 'threadnote session-start-hook --claude-payload'}]}],
            Stop: [ownStop, stopEntry],
          },
        });
        expect(isJsonObject(installed) && isJsonObject(installed.hooks) && installed.hooks.SessionStart).toHaveLength(
          1,
        );
        expect((yield* install(false)).output).toContain('already managed');
        yield* install(true);
        expect(yield* read).toEqual(original);
      }),
  );

  it.effect('repairs only existing Codex and Cursor installs, and a refused file does not stop the other', () =>
    EffectCore.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-repair-hooks-'});
      const system = SystemInfo.of({...(yield* SystemInfo), homeDirectory: home, environment: () => ({})});
      const config: RuntimeConfig = {
        account: 'local',
        agentContextHome: path.join(home, '.threadnote'),
        agentId: 'threadnote',
        manifestPath: path.join(home, 'manifest.yaml'),
        user: 'tester',
      };
      const codexPath = path.join(home, '.codex', 'hooks.json');
      const cursorPath = path.join(home, '.cursor', 'hooks.json');
      const repair = (dryRun = false) =>
        captureConsole(repairCodexAndCursorHooks(config, dryRun).pipe(EffectCore.provideService(SystemInfo, system)));
      const read = (file: string) => EffectCore.map(fs.readFileString(file), (raw): JsonObject => JSON.parse(raw));

      yield* repair();
      expect(yield* fs.exists(codexPath)).toBe(false);
      expect(yield* fs.exists(cursorPath)).toBe(false);

      // The entries of an install from before the pre-finish check.
      const {Stop: _stop, ...codexHooks} = hooksOf(withCodexHooks({}));
      const {beforeSubmitPrompt: _baseline, stop: _check, ...cursorHooks} = hooksOf(withCursorHooks({}, 'desktop'));
      const ownHook = {hooks: [{type: 'command', command: 'own-hook'}]};
      const promptHooks = codexHooks.UserPromptSubmit;
      if (!EffectArray.isArray(promptHooks)) throw new Error('Expected prompt hooks.');
      const oldCodex = JSON.stringify({hooks: {UserPromptSubmit: [...promptHooks, ownHook], Stop: [ownHook]}});
      const target = path.join(home, 'linked.json');
      yield* fs.makeDirectory(path.dirname(codexPath));
      yield* fs.makeDirectory(path.dirname(cursorPath));
      yield* fs.writeFileString(target, oldCodex);
      yield* fs.symlink(target, codexPath);
      yield* fs.writeFileString(cursorPath, JSON.stringify({version: 1, hooks: cursorHooks}));
      yield* repair(true);
      expect(cursorHooksAreCurrent(yield* read(cursorPath), 'desktop')).toBe(false);
      yield* repair();
      expect(yield* fs.readFileString(target)).toBe(oldCodex);
      expect(cursorHooksAreCurrent(yield* read(cursorPath), 'desktop')).toBe(true);

      yield* fs.remove(codexPath);
      yield* fs.writeFileString(codexPath, oldCodex);
      yield* fs.chmod(codexPath, 0o444);
      yield* fs.writeFileString(cursorPath, JSON.stringify({version: 1, hooks: cursorHooks}));
      expect((yield* repair()).output).toMatch(/codex hooks were not repaired: .*without owner write permission/u);
      expect(yield* fs.readFileString(codexPath)).toBe(oldCodex);
      expect(cursorHooksAreCurrent(yield* read(cursorPath), 'desktop')).toBe(true);
      yield* fs.chmod(codexPath, 0o644);
      const repaired = yield* repair();
      expect(codexHooksAreCurrent(yield* read(codexPath))).toBe(true);
      expect(yield* read(codexPath)).toMatchObject({
        hooks: {UserPromptSubmit: [...promptHooks, ownHook], Stop: [ownHook, {}]},
      });
      expect(repaired.output).toContain('/hooks');
      const once = yield* fs.readFileString(codexPath);
      expect((yield* repair()).output).toContain('Codex hooks already managed');
      expect(yield* fs.readFileString(codexPath)).toBe(once);
    }),
  );
});

const hooksOf = (settings: JsonObject): JsonObject => {
  if (!isJsonObject(settings.hooks)) throw new Error('Expected installed hook settings.');
  return settings.hooks;
};

describe('Codex hook install', () => {
  it('adds the managed commands after user hooks and removes only those exact commands', () => {
    const other = {hooks: [{type: 'command', command: 'other-hook', timeout: 3}], matcher: 'preserve-me'};
    const input = {
      custom: true,
      hooks: {Stop: [{hooks: [{type: 'command', command: 'stop-hook'}]}], UserPromptSubmit: [other]},
    };
    const installed = withCodexHooks(input);

    expect(withCodexHooks(installed)).toEqual(installed);
    expect(codexHooksAreCurrent(installed)).toBe(true);
    expect(installed).toMatchObject({
      custom: true,
      hooks: {
        Stop: [
          input.hooks.Stop[0],
          {
            hooks: [
              {
                command: `sh -c 'out=$(threadnote prefinish-hook --host codex 2>/dev/null) && printf "%s" "$out" || true'`,
                timeout: 12,
                type: 'command',
              },
            ],
          },
        ],
        UserPromptSubmit: [
          other,
          {
            hooks: [
              {
                command: 'threadnote codex-resume-hook',
                statusMessage: 'Loading Threadnote continuation context',
                timeout: 15,
                type: 'command',
              },
            ],
          },
        ],
      },
    });
    expect(withCodexHooks(installed, true)).toEqual(input);
  });

  it('changes old content in place and moves no hook, because Codex stores trust by position', () => {
    const current = hooksOf(withCodexHooks({}));
    const [group] = EffectArray.isArray(current.Stop) ? current.Stop : [];
    if (!isJsonObject(group) || !EffectArray.isArray(group.hooks)) throw new Error('Expected a managed group.');
    const [entry] = group.hooks;
    const old = {...(isJsonObject(entry) ? entry : {}), timeout: 1};
    const user = {type: 'command', command: 'user-hook'};
    const config = (...Stop: readonly unknown[]) => ({hooks: {...current, Stop}});

    expect(withCodexHooks(config({hooks: [old, user]}, {hooks: [user]}))).toEqual(
      config({hooks: [entry, user]}, {hooks: [user]}),
    );
    const duplicated = config({hooks: [old, user, entry]}, {hooks: [old]}, {hooks: [user]});
    expect(withCodexHooks(duplicated)).toEqual(
      config({hooks: [entry, user, entry]}, {hooks: [entry]}, {hooks: [user]}),
    );
    expect(withCodexHooks(duplicated, true)).toEqual({hooks: {Stop: [{hooks: [user]}, {hooks: [user]}]}});
    expect(withCodexHooks(config({hooks: [user]}))).toEqual(config({hooks: [user]}, group));
  });

  it('preserves arbitrary unrelated command order across install and removal', () => {
    fc.assert(
      fc.property(fc.array(fc.string({maxLength: 24}), {minLength: 1, maxLength: 30}), suffixes => {
        const entries = EffectArray.map(suffixes, suffix => ({hooks: [{type: 'command', command: `other-${suffix}`}]}));
        const input = {hooks: {UserPromptSubmit: entries, Stop: entries}};
        const appended = hooksOf(withCodexHooks(input));
        // The user can add hooks after the managed ones.
        const later = (event: string) => {
          const groups = appended[event];
          return EffectArray.isArray(groups) ? [...groups, ...entries] : [];
        };
        const extended = {hooks: {UserPromptSubmit: later('UserPromptSubmit'), Stop: later('Stop')}};
        expect(withCodexHooks(extended)).toEqual(extended);
        expect(withCodexHooks(extended, true)).toEqual({
          hooks: {UserPromptSubmit: [...entries, ...entries], Stop: [...entries, ...entries]},
        });
        const installed = withCodexHooks(input);

        expect(withCodexHooks(installed)).toEqual(installed);
        expect(withCodexHooks(installed, true)).toEqual(input);
      }),
      {numRuns: 100},
    );
  });
});
