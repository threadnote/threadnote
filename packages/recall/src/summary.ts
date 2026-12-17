import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';
import type {RecallCandidate, RecallSignals} from './rank.js';
import {cachedRecallLexicalTerms, recallQueryTerms} from './tokenize.js';

const SUMMARY_LINE_CHARACTERS = 160;
const SUMMARY_TITLE_CHARACTERS = 100;
const SUMMARY_TERM_LIMIT = 4;
const MEANING_MATCH_MINIMUM = 0.15;

/** What a reader needs to judge one result without opening it. */
export interface RecallResultSummary {
  /** Absent when the memory has no time stamp or the caller gives no current time. */
  readonly age?: string;
  readonly title: string;
  /** The content line that shares the most words with the query; the first one when no line shares a word. */
  readonly line: string;
  /** Why the result matches, in words. */
  readonly why: string;
}

export function recallResultSummary(
  query: string,
  candidate: RecallCandidate,
  signals: Pick<RecallSignals, 'graph' | 'semantic'>,
  now: Date | undefined,
): RecallResultSummary {
  const queryTerms = EffectArray.filter(EffectArray.dedupe(recallQueryTerms(query)), term => !/\s/u.test(term));
  const matchesIn = (value: string) => {
    const terms = new Set(cachedRecallLexicalTerms(value));
    return EffectArray.filter(queryTerms, term => terms.has(term));
  };
  const topic = Effect.pipe(candidate.fields?.topic ?? '', EffectString.replace(/[-_]+/gu, ' '));
  const title = oneLine(topic || candidate.fields?.title || candidate.uri);
  const inTitle = matchesIn(
    EffectArray.join([title, candidate.fields?.title ?? '', ...(candidate.fields?.keywords ?? [])], ' '),
  );
  const inText = EffectArray.filter(matchesIn(candidate.text), term => !inTitle.includes(term));
  let line = '';
  let best = -1;
  for (const raw of Effect.pipe(candidate.text, EffectString.split(/\r?\n/u))) {
    const content = oneLine(Effect.pipe(raw, EffectString.replace(/^[\s>*+-]+/u, '')));
    if (content.length === 0 || /^(?:#|```|---|\||<!--)/u.test(content) || content === title) continue;
    const matches = matchesIn(content).length;
    if (matches > best) {
      best = matches;
      line = content;
    }
  }
  const words = (label: string, terms: readonly string[]) =>
    terms.length === 0 ? [] : [`${label}: ${EffectArray.join(terms.slice(0, SUMMARY_TERM_LIMIT), ', ')}`];
  const why = [
    ...words('title has', inTitle),
    ...words('text has', inText),
    ...(signals.semantic >= MEANING_MATCH_MINIMUM ? ['similar meaning'] : []),
    ...(signals.graph > 0 ? ['linked to another result'] : []),
  ];
  const age = recallResultAge(candidate.timestamp, now);
  return {
    ...(age === undefined ? {} : {age}),
    title: shorten(title, SUMMARY_TITLE_CHARACTERS),
    line: shorten(line, SUMMARY_LINE_CHARACTERS),
    why: why.length === 0 ? 'you asked for this memory' : EffectArray.join(why, '; '),
  };
}

/** The age of a memory in the largest useful unit. */
function recallResultAge(timestamp: string | undefined, now: Date | undefined): string | undefined {
  const recorded = timestamp === undefined ? Number.NaN : Date.parse(timestamp);
  if (now === undefined || !Number.isFinite(recorded)) return undefined;
  const days = Math.floor(Math.max(0, now.getTime() - recorded) / 86_400_000);
  if (days === 0) return 'today';
  if (days < 60) return `${days} day${days === 1 ? '' : 's'} old`;
  return `${Math.floor(days / 30)} months old`;
}

const oneLine = (value: string) => Effect.pipe(value, EffectString.replace(/[\s\p{Cc}]+/gu, ' '), EffectString.trim);
const shorten = (value: string, characters: number) =>
  value.length <= characters ? value : `${Effect.pipe(value, EffectString.slice(0, characters - 1))}…`;
