import {Array as EffectArray} from 'effect';
import {expect, it} from 'vitest';
import {patchFiles} from '../../src/context_brief/patch_paths.js';

it('takes each path from the file lines of a patch, and none from its content', () => {
  const patch = [
    '*** Begin Patch',
    '  *** Update File: src/a.ts',
    '*** Move to: src/with space.ts\r',
    '@@ *** Update File: src/section.ts',
    ' *** Update File: src/context.ts',
    '+*** Add File: src/added.ts',
    '-*** Delete File: src/removed.ts',
    '*** End of File',
    '*** Delete File: /other/b.ts ',
    '*** Add File: ../c.ts',
    '+src/text.ts\r*** Add File: src/return.ts\u2028*** Add File: src/separator.ts',
    '*** End Patch',
  ];
  expect(patchFiles(EffectArray.join(patch, '\n'))).toEqual([
    'src/a.ts',
    'src/with space.ts',
    '/other/b.ts',
    '../c.ts',
  ]);
  expect(patchFiles('src/a.ts')).toEqual([]);
});
