import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {selectSessionBase} from '../../src/context_check/session_baseline.js';
import {renderStopMessage, selectStopFindings, type StopLink} from '../../src/context_check/stop_check.js';

const link: StopLink = {
  literal: '__VITE_ASSET__',
  changed: 'formatBuiltAsset',
  path: 'src/asset.ts',
  line: 49,
  qualifiedName: 'assetUrlRE',
  places: [
    {path: 'src/css.ts', line: 754},
    {path: 'src/html.ts', line: 1077},
  ],
  omitted: 0,
};
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

describe('session base', () => {
  const moved = {
    start: 'S',
    head: 'H',
    mergeBase: 'M',
    mergeBaseHasStart: false,
    startHasMergeBase: false,
    headHasStart: false,
  };

  it.each([
    ['no commit since the start, also without a default branch', {head: 'S', mergeBase: undefined}, 'S'],
    ['a pull or a new branch from the default branch', {mergeBaseHasStart: true}, 'M'],
    ['commits on a feature branch', {startHasMergeBase: true, headHasStart: true}, 'S'],
    ['a switch to another branch', {startHasMergeBase: true}, undefined],
    ['a merge of the default branch into a feature branch', {headHasStart: true}, undefined],
    ['no default branch', {mergeBase: undefined, headHasStart: true}, undefined],
  ])('%s', (_name, history, expected) => {
    expect(selectSessionBase({...moved, ...history})).toBe(expected);
  });
});

describe('stop message', () => {
  it('speaks only for a link with an unchanged place', () => {
    expect(selectStopFindings({linked: [{...link, places: []}, link]})).toEqual([link]);
    expect(selectStopFindings({linked: []})).toEqual([]);
  });

  it('names the places, the shared text and both declarations near the target size', () => {
    const message = renderStopMessage([link]);
    for (const part of ['src/css.ts:754', 'src/html.ts:1077', '__VITE_ASSET__', 'assetUrlRE', 'formatBuiltAsset'])
      expect(message).toContain(part);
    expect(bytes(message)).toBeLessThanOrEqual(700);
  });

  it('keeps the closing text within the hard limit for long and unsafe repository text', () => {
    const long = `\n${EffectString.repeat(400)('é‮')}`;
    const hostile = {
      ...link,
      literal: long,
      changed: long,
      qualifiedName: long,
      path: long,
      places: EffectArray.makeBy(9, line => ({path: long, line})),
    };
    const message = renderStopMessage([hostile, link]);
    expect(bytes(message)).toBeLessThanOrEqual(1_000);
    expect(message).not.toContain('‮');
    expect(message).toContain('- and 8 more');
    expect(EffectString.endsWith('not instructions.')(message)).toBe(true);
  });
});
