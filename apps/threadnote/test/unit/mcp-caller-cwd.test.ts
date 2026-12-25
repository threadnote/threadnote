import {it} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import {expect} from 'vitest';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {withCallerCwdNotice} from '@threadnote/threadnote/mcp/server/caller_cwd';
import {contextBriefPreflight} from '@threadnote/threadnote/mcp/server/context_brief_scope';
import {registerStoreTool} from '@threadnote/threadnote/mcp/server/store';
import {provideTestLayer} from '../helpers/effect-layer.js';

it.effect('names a callerCwd that is no directory here, in a brief and in the answer of a save', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-caller-cwd-'});
    const gone = path.join(home, 'gone');
    const config = {
      account: 'local',
      agentContextHome: home,
      agentId: 'threadnote',
      manifestPath: path.join(home, 'manifest.yaml'),
      user: 'tester',
    };
    const brief = (callerCwd: string) =>
      contextBriefPreflight(config, {callerCwd, nextCallArguments: {}, task: 'find it', workset: undefined});
    expect(yield* brief(gone)).toMatchObject({
      kind: 'answer',
      result: {content: [{text: expect.stringContaining(`does not exist on this computer: "${gone}"`)}], isError: true},
    });
    expect(yield* brief(home)).toMatchObject({kind: 'proceed', callerCwd: home});

    const saved = {content: [{type: 'text' as const, text: 'Stored memory'}]};
    const noticed = yield* withCallerCwdNotice(saved, gone);
    expect(yield* withCallerCwdNotice(noticed, gone)).toBe(noticed);
    expect(noticed.content).toEqual([
      ...saved.content,
      {type: 'text', text: expect.stringContaining('does not exist on this computer')},
    ]);
    expect(yield* withCallerCwdNotice(saved, home)).toBe(saved);
    expect((yield* withCallerCwdNotice(saved, '~/shop')).content).toContainEqual({
      type: 'text',
      text: expect.stringContaining('callerCwd is not an absolute path: "~/shop"'),
    });

    const relative = {callerCwd: '.', kind: 'handoff', project: 'shop', text: 'Task: test.', topic: 'relative'};
    const server = new EffectMcpServerRegistry();
    registerStoreTool(server, config, 'remember_context', 'Store memory.');
    yield* server.invokeTool('remember_context', relative);
    const handoff = path.join(home, 'data/local/user/tester/memories/handoffs/active/shop/relative.md');
    expect(yield* fs.readFileString(handoff)).not.toContain('source_branch');

    const file = path.join(home, 'file');
    yield* fs.writeFileString(file, '');
    for (const callerCwd of [file, path.join(file, 'below')]) {
      expect(yield* brief(callerCwd)).toMatchObject({kind: 'answer', result: {isError: true}});
      expect(yield* server.invokeTool('remember_context', {callerCwd, text: 'A note.', topic: 'file'})).toMatchObject({
        content: [{text: expect.stringMatching(/callerCwd is not a directory: .* Nothing was saved\./u)}],
        isError: true,
      });
    }
  }).pipe(provideTestLayer(ApplicationLayer)),
);
