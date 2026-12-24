import {Array as EffectArray, pipe} from 'effect';
import * as EffectString from 'effect/String';
import type {RecallCandidate} from './rank.js';
import {RECALL_FILLER_WORDS} from './summary.js';
import {cachedRecallLexicalTerms, recallLexicalTerms, recallTokens} from './tokenize.js';

const WORD_MINIMUM_CHARACTERS = 4;
/** The longest words of a long task say what it is about. The others are often function words, in any language. */
const SUBJECT_WORD_LIMIT = 8;
const SHARED_SUBJECT_WORDS = 2;
/** A shorter note has one subject, so it is not split into sentences. */
const SHORT_NOTE_CHARACTERS = 400;

/** Words of a query that name the memory store or the request, or only shape the question. */
const STOP_WORDS: ReadonlySet<string> = new Set(
  pipe(
    'about after agent anything been branch case current does durable find feature features from handoff have ' +
      'into issue issues knowledge latest memory memories project recall repo repository related search stored ' +
      'than that them then they this the were what when which while with workspace worktree your',
    EffectString.split(' '),
  ),
);

/** Words that name the kind of work in a coding task. Notes about any subject contain them. */
const WORK_WORDS: ReadonlySet<string> = new Set(
  pipe(
    'adds added change changes changed code create creates file files fixes function functions implement method ' +
      'remove rename test tests type types unit update write',
    EffectString.split(' '),
  ),
);

/** A sentence ends at its punctuation, an empty line or the next list item, heading, quote or table row. */
const SENTENCE_END = /(?<=[.!?;])\s+|\n(?=[^\S\n]*(?:\n|[#>*|+-]|\d+[.)]))/u;

/** The distinctive tokens of a query, once each: words of four characters, and three characters such as API or 429. */
export function recallQueryTokens(query: string): readonly string[] {
  const seen = new Set<string>();
  return EffectArray.filter(recallTokens(query), token => {
    const characters = [...token].length;
    const distinctive =
      characters >= WORD_MINIMUM_CHARACTERS || (characters === 3 && /\p{Lu}.*\p{Lu}|\p{N}/u.test(token));
    const normalized = EffectString.toLowerCase(token);
    if (!distinctive || STOP_WORDS.has(normalized) || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

/** The words that say what the task is about, the longest first. An identifier gives its separate words. */
export function recallSubjectWords(task: string): readonly string[] {
  const words = EffectArray.flatMap(recallQueryTokens(task), token =>
    EffectArray.filter(
      splitTerms(recallLexicalTerms(token)),
      word =>
        (word.length >= WORD_MINIMUM_CHARACTERS || token.length < WORD_MINIMUM_CHARACTERS) &&
        !/[._/-]|'s$/u.test(word) &&
        !STOP_WORDS.has(word) &&
        !RECALL_FILLER_WORDS.has(word) &&
        !WORK_WORDS.has(word),
    ),
  );
  return EffectArray.dedupe(words)
    .sort((left, right) => right.length - left.length)
    .slice(0, SUBJECT_WORD_LIMIT);
}

/**
 * Whether one sentence, one field or the whole of a short note has two subject words of the task, or the only one that
 * the task has. Two words far apart in a long note say nothing about its subject. The name of the project is in most
 * of its notes, so it does not count.
 */
export function noteSharesSubjectWords(subjectWords: readonly string[], note: RecallCandidate): boolean {
  const projectWords = new Set(cachedRecallLexicalTerms(note.fields?.project ?? ''));
  const wanted = EffectArray.filter(subjectWords, word => !projectWords.has(word));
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
      (note.text.length <= SHORT_NOTE_CHARACTERS ||
        EffectArray.some(pipe(note.text, EffectString.split(SENTENCE_END)), sentence =>
          isShared(recallLexicalTerms(sentence)),
        )))
  );
}

/** A camel-case identifier is one term with spaces between its words. */
function splitTerms(terms: readonly string[]): readonly string[] {
  return EffectArray.flatMap(terms, term => pipe(term, EffectString.split(' ')));
}
