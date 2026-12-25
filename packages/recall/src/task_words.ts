import {Array as EffectArray, pipe} from 'effect';
import * as EffectString from 'effect/String';
import type {RecallCandidate} from './rank.js';
import {RECALL_FILLER_WORDS} from './summary.js';
import {cachedRecallLexicalTerms, recallLexicalTerms, recallTokens} from './tokenize.js';

const WORD_MINIMUM_CHARACTERS = 4;
/** Names and long words say what a long task is about. The others are often function words, in any language. */
const SUBJECT_WORD_LIMIT = 8;
const SHARED_SUBJECT_WORDS = 2;
/** The part of the weight of all subject words that the shared words need: just below two of eight equal words. */
const SHARED_WEIGHT_MINIMUM = 0.24;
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

/** Words that do not say what a query of only short words is about. */
const COMMON_WORDS: ReadonlySet<string> = new Set([
  ...RECALL_FILLER_WORDS,
  ...pipe('add app ask bug end fix hey job new old per run set try two via', EffectString.split(' ')),
]);

/** Words that name the kind of work in a coding task. Notes about any subject contain them. */
const WORK_WORDS: ReadonlySet<string> = new Set(
  pipe(
    'adds added change changes changed code create creates file files fixes function functions implement method ' +
      'remove rename test tests type types unit update write',
    EffectString.split(' '),
  ),
);

/** Words that ask to go on with work, but do not say with which work. */
const RESUME_WORDS: ReadonlySet<string> = new Set(
  pipe(
    'active blocker blockers branch carry continuation continue continuing current everything last latest left next ' +
      'open pending previous previously proceed progress project remaining repo repository state status step steps task ' +
      'today todo unfinished work working yesterday',
    EffectString.split(' '),
  ),
);

/** Words that, with nothing more specific, ask to resume earlier work. */
const CONTINUE_WORDS: ReadonlySet<string> = new Set(
  pipe('complete finish handoff pick resume rest session started stopped', EffectString.split(' ')),
);

const GO_ON_WORDS: ReadonlySet<string> = new Set([
  'carry',
  'continue',
  'continuing',
  'finish',
  'pick',
  'proceed',
  'resume',
]);

/** Words that say what to do. One alone does not say with which work; two in one topic do, such as `session-start`. */
const ACTION_WORDS: ReadonlySet<string> = new Set([...WORK_WORDS, ...CONTINUE_WORDS, 'check', 'fix', 'fixed', 'start']);

/** A sentence ends at its punctuation, an empty line or the next list item, heading, quote or table row. */
const SENTENCE_END = /(?<=[.!?;])\s+|\n(?=[^\S\n]*(?:\n|[#>*|+-]|\d+[.)]))/u;

/**
 * The distinctive tokens of a query, once each: words of four characters and three characters such as API or 429. Names
 * and long words come first. When they are only filler words, as in "where do we use sql", words of three letters count.
 */
export function recallQueryTokens(query: string): readonly string[] {
  const words = EffectArray.filter(recallTokens(query), token => !STOP_WORDS.has(EffectString.toLowerCase(token)));
  const distinctive = EffectArray.filter(
    words,
    word => !isShortWord(word) || ([...word].length === 3 && /\p{Lu}.*\p{Lu}|\p{N}/u.test(word)),
  );
  const short = EffectArray.every(distinctive, isFillerWord)
    ? EffectArray.filter(words, word => /^[a-z]{3}$/iu.test(word) && !COMMON_WORDS.has(EffectString.toLowerCase(word)))
    : [];
  const seen = new Set<string>();
  const tokens = EffectArray.filter(short.length > 0 ? short : distinctive, token => {
    const normalized = EffectString.toLowerCase(token);
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
  return tokens.sort((left, right) => tokenScore(right) - tokenScore(left));
}

/** The query tokens without filler words when all are shorter than four characters, else undefined. */
export function recallShortQueryTokens(query: string): readonly string[] | undefined {
  const tokens = EffectArray.filter(recallQueryTokens(query), token => !isFillerWord(token));
  return EffectArray.every(tokens, isShortWord) ? tokens : undefined;
}

const isShortWord = (word: string): boolean => [...word].length < WORD_MINIMUM_CHARACTERS;

const isFillerWord = (word: string): boolean => RECALL_FILLER_WORDS.has(EffectString.toLowerCase(word));

function tokenScore(token: string): number {
  return token.length + (/\p{Lu}/u.test(token) ? 8 : 0) + (/[\p{N}_.-]/u.test(token) ? 6 : 0);
}

/** The words that say what the task is about, the best first. An identifier gives its separate words. */
export function recallSubjectWords(task: string): readonly string[] {
  const words = EffectArray.flatMap(recallQueryTokens(task), token => {
    const [whole, ...rest] = recallLexicalTerms(token);
    const parts = EffectArray.filter(splitTerms(rest), part => part.length >= WORD_MINIMUM_CHARACTERS);
    return parts.length > 0 ? parts : [whole];
  });
  return EffectArray.filter(
    EffectArray.dedupe(words),
    word => !STOP_WORDS.has(word) && !RECALL_FILLER_WORDS.has(word) && !WORK_WORDS.has(word),
  ).slice(0, SUBJECT_WORD_LIMIT);
}

/** All words of the task that can name a note in its title: also short ones, such as sso, and words of the work. */
export function recallTitleWords(task: string): readonly string[] {
  return EffectArray.filter(
    EffectArray.dedupe(splitTerms(recallLexicalTerms(task))),
    word => word.length > 1 && !RECALL_FILLER_WORDS.has(word),
  );
}

export interface RecallTaskWords {
  readonly subject: readonly string[];
  /** Of the title words. They contain the subject words. */
  readonly weights: ReadonlyMap<string, number>;
}

/**
 * Whether a note is about the task. One word of the task in the title, topic or keywords is enough. Elsewhere two
 * subject words are necessary: in one sentence, in the identifiers or in a short note. The words must hold enough of the
 * weight of all subject words. Words far apart in a long note say nothing about its subject, and one word there does not
 * count at all. The name of the project is in most of its notes, so it counts only when nothing else is left.
 */
export function noteSharesTaskWords({subject, weights}: RecallTaskWords, note: RecallCandidate): boolean {
  const projectWords = new Set(cachedRecallLexicalTerms(note.fields?.project ?? ''));
  const withoutProject = (words: readonly string[]) => {
    const others = EffectArray.filter(words, word => !projectWords.has(word));
    return others.length > 0 ? others : words;
  };
  const wanted = withoutProject(subject);
  const titleWords = withoutProject([...weights.keys()]);
  const needed = Math.max(1, Math.min(SHARED_SUBJECT_WORDS, wanted.length));
  const weight = (words: readonly string[]) =>
    EffectArray.reduce(words, 0, (total, word) => total + (weights.get(word) ?? 0));
  const neededWeight = SHARED_WEIGHT_MINIMUM * weight(wanted.length > 0 ? wanted : titleWords);
  const isShared = (terms: readonly string[], count = needed, words = wanted) => {
    const noteWords = new Set(splitTerms(terms));
    const shared = EffectArray.filter(words, word => noteWords.has(word));
    return shared.length >= count && weight(shared) >= neededWeight;
  };
  const {identifiers = [], keywords = [], title = '', topic = ''} = note.fields ?? {};
  return (
    EffectArray.some([title, topic, EffectArray.join(keywords, ' ')], field =>
      isShared(cachedRecallLexicalTerms(field), 1, titleWords),
    ) ||
    isShared(cachedRecallLexicalTerms(EffectArray.join(identifiers, ' '))) ||
    (isShared(cachedRecallLexicalTerms(note.text)) &&
      (note.text.length <= SHORT_NOTE_CHARACTERS ||
        (needed > 1 &&
          EffectArray.some(pipe(note.text, EffectString.split(SENTENCE_END)), sentence =>
            isShared(recallLexicalTerms(sentence)),
          ))))
  );
}

/** The words of a text, without the name of the project and the words that ask to go on. */
function resumeTitleWords(text: string, project: string): readonly string[] {
  const projectWords = new Set(splitTerms(cachedRecallLexicalTerms(project)));
  return EffectArray.filter(recallTitleWords(text), word => !RESUME_WORDS.has(word) && !projectWords.has(word));
}

/** The words of a resume task that can say which work it means. "Continue the last work" has none. */
export function recallResumeWords(task: string, project = ''): readonly string[] {
  return EffectArray.filter(resumeTitleWords(task, project), word => !ACTION_WORDS.has(word));
}

/** Whether a prompt has a word that asks to go on, such as "continue". "What is the current branch?" has none. */
export const hasContinueWord = (prompt: string): boolean =>
  EffectArray.some(recallTitleWords(prompt), word => GO_ON_WORDS.has(word));

/** Whether a prompt asks to go on with earlier work and with nothing else: "continue", but not "fix the tests" or "hi". */
export function asksOnlyToResume(prompt: string, project = ''): boolean {
  return (
    EffectArray.some(recallTitleWords(prompt), word => RESUME_WORDS.has(word) || CONTINUE_WORDS.has(word)) &&
    EffectArray.every(resumeTitleWords(prompt, project), word => CONTINUE_WORDS.has(word))
  );
}

/** Whether the words of a resume task choose this handoff. */
export function handoffFitsResumeTask(task: string, handoff: RecallCandidate): boolean {
  const {project = '', topic = ''} = handoff.fields ?? {};
  const taskWords = new Set(resumeTitleWords(task, project));
  const topicWords = resumeTitleWords(topic, project);
  const shared = EffectArray.filter(topicWords, word => taskWords.has(word));
  // One word is enough when it is the whole topic, but "the last session" does not mean the topic `session`.
  const isWholeTopic = topicWords.length === 1 && shared.length === 1 && !CONTINUE_WORDS.has(shared[0] ?? '');
  if (shared.length >= SHARED_SUBJECT_WORDS || isWholeTopic) return true;
  const words = recallResumeWords(task, project);
  const subject = EffectArray.filter(recallSubjectWords(task), word => words.includes(word));
  const [title = ''] = /^task:.*$/mu.exec(handoff.text) ?? [];
  return noteSharesTaskWords(
    {subject, weights: new Map(EffectArray.map(words, word => [word, 1]))},
    {...handoff, fields: {...handoff.fields, title}},
  );
}

/** A camel-case identifier is one term with spaces between its words. */
function splitTerms(terms: readonly string[]): readonly string[] {
  return EffectArray.flatMap(terms, term => pipe(term, EffectString.split(' ')));
}
