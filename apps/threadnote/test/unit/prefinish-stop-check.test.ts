import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {selectSessionBase} from '../../src/context_check/session_baseline.js';
import {renderStopMessage, speaksForLink, type StopFinding} from '../../src/context_check/stop_check.js';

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
  it.each([
    ['an unchanged pattern, a short writer and no changed user', {}, true],
    ['a function that contains the pattern', {linkedIsPattern: false}, false],
    ['a changed declaration of 101 lines', {changedLines: 101}, false],
    ['a changed user', {changedUser: true}, false],
  ])('trigger: %s', (_name, facts, expected) => {
    expect(speaksForLink({linkedIsPattern: true, changedLines: 100, changedUser: false, ...facts})).toBe(expected);
  });

  it('stays within the hard limit for long and unsafe repository text', () => {
    const long = `\n"${EffectString.repeat(400)('é‮')}`;
    const hostile: StopFinding = {
      literal: long,
      changed: long,
      qualifiedName: long,
      path: long,
      line: 49,
      places: EffectArray.makeBy(9, line => ({path: long, line})),
      more: false,
    };
    const message = renderStopMessage([hostile, hostile]);
    expect(new TextEncoder().encode(message).byteLength).toBeLessThanOrEqual(1_000);
    expect(message).not.toContain('\u202e');
    expect(message).toContain('- and 8 more');
    expect(EffectString.endsWith('why they need no change.')(message)).toBe(true);
    // The evidence can count one place twice, so a number is given only when it is exact.
    expect(renderStopMessage([{...hostile, more: true}])).toContain('\n- and more\n');
  });
});
