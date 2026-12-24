import {it} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import {expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {withMissingCallerCwdNotice} from '@threadnote/threadnote/mcp/server/caller_cwd';
import {contextBriefPreflight} from '@threadnote/threadnote/mcp/server/context_brief_scope';
import {provideTestLayer} from '../helpers/effect-layer.js';

it.effect('names a callerCwd that does not exist, in a brief and in the receipt of a save', () =>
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
    const noticed = yield* withMissingCallerCwdNotice(saved, gone);
    expect(yield* withMissingCallerCwdNotice(noticed, gone)).toBe(noticed);
    expect(noticed.content).toEqual([
      ...saved.content,
      {type: 'text', text: expect.stringContaining('does not exist on this computer')},
    ]);
    expect(yield* withMissingCallerCwdNotice(saved, home)).toBe(saved);
  }).pipe(provideTestLayer(ApplicationLayer)),
);
