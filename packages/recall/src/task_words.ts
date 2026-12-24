import {Array as EffectArray, pipe} from 'effect';
import * as EffectString from 'effect/String';
import type {RecallCandidate} from './rank.js';
import {RECALL_FILLER_WORDS} from './summary.js';
import {cachedRecallLexicalTerms, recallLexicalTerms} from './tokenize.js';

const SUBJECT_WORD_MINIMUM_CHARACTERS = 4;
const SHARED_SUBJECT_WORDS = 2;

/** Words that name the kind of work in a coding task. Notes about any subject contain them. */
const WORK_WORDS: ReadonlySet<string> = new Set(
  pipe(
    'adds added change changes changed code create creates file files fixes function functions implement method ' +
      'remove rename test tests type types unit update write',
    EffectString.split(' '),
  ),
);

/** A sentence ends at its punctuation, an empty line or the next list item, heading, quote or table row. */
const SENTENCE_END = /(?<=[.!?;])\s+|\n(?=\s*(?:\n|[#>*|+-]|\d+[.)]))/u;

/** The words that say what the task is about, from its lexical terms. An identifier gives its separate words. */
export function recallSubjectWords(taskTerms: readonly string[]): ReadonlySet<string> {
  return new Set(
    EffectArray.filter(
      splitTerms(taskTerms),
      word =>
        word.length >= SUBJECT_WORD_MINIMUM_CHARACTERS &&
        !/[._/-]/u.test(word) &&
        !RECALL_FILLER_WORDS.has(word) &&
        !WORK_WORDS.has(word),
    ),
  );
}

/**
 * Whether one sentence or one field of the note has two subject words of the task, or the only one that the task has.
 * Two words far apart in a long note say nothing about its subject. The name of the project is in most of its notes,
 * so it does not count.
 */
export function noteSharesSubjectWords(subjectWords: ReadonlySet<string>, note: RecallCandidate): boolean {
  const projectWords = new Set(cachedRecallLexicalTerms(note.fields?.project ?? ''));
  const wanted = EffectArray.filter([...subjectWords], word => !projectWords.has(word));
  if (wanted.length === 0) return false;
  const needed = Math.min(SHARED_SUBJECT_WORDS, wanted.length);
  const isShared = (terms: readonly string[]) => {
    const words = new Set(splitTerms(terms));
    return EffectArray.filter(wanted, word => words.has(word)).length >= needed;
  };
  const {identifiers = [], keywords = [], title = '', topic = ''} = note.fields ?? {};
  return (
    EffectArray.some([title, topic, EffectArray.join(keywords, ' '), EffectArray.join(identifiers, ' ')], field =>
      isShared(cachedRecallLexicalTerms(field)),
    ) ||
    (isShared(cachedRecallLexicalTerms(note.text)) &&
      EffectArray.some(pipe(note.text, EffectString.split(SENTENCE_END)), sentence =>
        isShared(recallLexicalTerms(sentence)),
      ))
  );
}

/** A camel-case identifier is one term with spaces between its words. */
function splitTerms(terms: readonly string[]): readonly string[] {
  return EffectArray.flatMap(terms, term => pipe(term, EffectString.split(' ')));
}
