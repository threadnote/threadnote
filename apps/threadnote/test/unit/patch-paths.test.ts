import * as BunPath from '@effect/platform-bun/BunPath';
import {expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {COMMAND_PATHS_MAXIMUM} from '../../src/context_brief/command_paths.js';
import {patchPaths} from '../../src/context_brief/patch_paths.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const read = (lines: readonly string[]) =>
  patchPaths(EffectArray.join(['*** Begin Patch', ...lines, '*** End Patch'], '\n'), '/repo').pipe(
    provideTestLayer(BunPath.layerPosix),
  );

it.effect('takes each path from the file lines of a patch, and none from its content', () =>
  Effect.gen(function* () {
    expect(
      yield* read([
        '*** Update File: src/a.ts',
        '*** Move to: src/with space.ts\r',
        '@@ *** Update File: src/section.ts',
        ' *** Update File: src/context.ts',
        '+*** Add File: src/added.ts',
        '-*** Delete File: src/removed.ts',
        '*** End of File',
        '*** Delete File: /other/b.ts ',
        '*** Add File: ../c.ts',
        '+src/text.ts',
        '*** Update File: src/a.ts',
        `*** Update File: ${EffectString.repeat(5_000)('x')}`,
        '*** Update File: nul\0.ts',
      ]),
    ).toEqual(['/repo/src/a.ts', '/repo/src/with space.ts', '/other/b.ts', '/c.ts']);
    expect(yield* read(['src/a.ts'])).toEqual([]);
  }),
);

it.effect('gives a limited number of paths, and reads a large patch', () =>
  Effect.gen(function* () {
    const filler = EffectArray.makeBy(5_000, index => `+${EffectString.repeat(80)(' ')}${index}`);
    const files = EffectArray.makeBy(COMMAND_PATHS_MAXIMUM + 5, index => `*** Update File: src/${index}.ts`);
    expect(yield* read([...filler, ...files])).toHaveLength(COMMAND_PATHS_MAXIMUM);
  }),
);

it.effect('ignores a path on another network share', () =>
  Effect.gen(function* () {
    const patch = '*** Update File: \\\\foreign\\share\\a.ts\n*** Update File: src\\b.ts\n';
    expect(yield* patchPaths(patch, 'C:\\repo')).toEqual(['C:\\repo\\src\\b.ts']);
  }).pipe(provideTestLayer(BunPath.layerWin32)),
);
