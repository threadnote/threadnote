import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeNoteSaveFixture} from '../helpers/note-save-fixture.js';

const FULL = 'Applies to: a retry\nInvariant: keep the request id';

const fixture = Effect.gen(function* () {
  const {save} = yield* makeNoteSaveFixture('threadnote-note-fields-');
  /** The missing lines in the structured result, the text that names them, and the stored address. */
  return {
    save: (input: Readonly<Record<string, unknown>>) =>
      Effect.map(save(input), ({failed, structured, texts, uri}) => ({
        failed,
        hints: EffectArray.filter(texts, EffectString.includes('save the note again')),
        missing: structured.missingNoteLines,
        uri,
      })),
  };
});

describe('the lines of a note that cites code', () => {
  effectIt.effect('a save succeeds and names the missing lines with the address for a replacement', () =>
    Effect.gen(function* () {
      const {save} = yield* fixture;
      const none = yield* save({text: 'Keep the request id.', topic: 'none'});
      expect(none).toMatchObject({failed: false, missing: ['Applies to', 'Invariant']});
      expect(none.hints).toEqual([expect.stringContaining(`replaceUri: "${none.uri}"`)]);
      expect(yield* save({text: 'Applies to: a retry\n\nKeep the id.', topic: 'one'})).toMatchObject({
        failed: false,
        missing: ['Invariant'],
      });
      // A sample is not a line of the note.
      expect(yield* save({text: `\`\`\`\n${FULL}\n\`\`\``, topic: 'sample'})).toMatchObject({
        missing: ['Applies to', 'Invariant'],
      });
      // The hint tells how to repair the note.
      expect(yield* save({replaceUri: none.uri, text: FULL, topic: 'none'})).toMatchObject({failed: false, hints: []});
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('other saves have no such text', () =>
    Effect.gen(function* () {
      const {save} = yield* fixture;
      const text = 'Keep the request id.';
      for (const input of [
        {text: FULL, topic: 'full'},
        {kind: 'handoff', text, topic: 'handoff'},
        {kind: 'preference', text, topic: 'preference'},
        {codeRefs: [], text, topic: 'no-code'},
        {outcome: {attempted: 'A retry', result: 'failed'}, text, topic: 'outcome'},
      ]) {
        const saved = yield* save(input);
        expect(saved, input.topic).toMatchObject({failed: false, hints: []});
        expect(saved.missing, input.topic).toBeUndefined();
      }
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
