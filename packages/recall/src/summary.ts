import {Array as EffectArray, pipe} from 'effect';
import * as EffectString from 'effect/String';
import type {RecallCandidate, RecallSignals} from './rank.js';
import {isExternalResourceUri} from '@threadnote/store/external-resource';
import {cachedRecallLexicalTerms} from './tokenize.js';

const SUMMARY_LINE_CHARACTERS = 160;
const SUMMARY_TITLE_CHARACTERS = 100;
const SUMMARY_TERM_LIMIT = 4;
const MEANING_MATCH_MINIMUM = 0.15;

/** What a reader needs to judge one result without opening it. */
export interface RecallResultSummary {
  /** Absent when the memory has no time stamp or the caller gives no current time. */
  readonly age?: string;
  readonly title: string;
  /**
   * The content line that shares the most words with the query; the first one when no line shares a word. Absent for
   * external resources, because their text is not the user's.
   */
  readonly line?: string;
  /** Why the result matches, in words. Absent when no word or meaning explains it, so other reasons are shown. */
  readonly why?: string;
}

/** Words that shape an English question but do not say what it is about. */
export const RECALL_FILLER_WORDS: ReadonlySet<string> = new Set(
  pipe(
    "about after again all also and any anyone anything are aren't because been before being both but can can't " +
      "cannot could couldn't did didn't does doesn't doing don't each either ever every few for from get gets getting " +
      "give given goes going gone got had has hasn't have haven't having her here him his how into is isn't it's its " +
      "just keep know let let's like make makes many may maybe might more most much must need needs not now off once one " +
      "only other our ours out over own please put same say says see seem seems shall she should shouldn't some someone " +
      "something still such take tell than that that's the their them then there these they thing things this those through " +
      "too under until upon use used uses using very want wants was wasn't way were weren't what what's when where whether which while who " +
      "whom whose why will with within without won't would wouldn't yes yet you your yours",
    EffectString.split(' '),
  ),
);

/** `recallLexicalTerms` of a query without its filler words. A query of filler words only keeps all its terms. */
function recallQueryTerms(value: string): readonly string[] {
  const terms = cachedRecallLexicalTerms(value);
  const topical = EffectArray.filter(terms, term => !RECALL_FILLER_WORDS.has(term));
  return topical.length === 0 ? terms : topical;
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
  const topic = pipe(candidate.fields?.topic ?? '', EffectString.replace(/[-_]+/gu, ' '));
  const title = oneLine(topic || candidate.fields?.title || candidate.uri);
  const inTitle = matchesIn(
    EffectArray.join([title, candidate.fields?.title ?? '', ...(candidate.fields?.keywords ?? [])], ' '),
  );
  const inText = EffectArray.filter(matchesIn(candidate.text), term => !inTitle.includes(term));
  let line = '';
  let best = -1;
  for (const raw of pipe(candidate.text, EffectString.split(/\r?\n/u))) {
    const content = oneLine(pipe(raw, EffectString.replace(/^[\s>*+-]+/u, '')));
    if (
      content.length === 0 ||
      /^(?:#|```|---|\||<!--)/u.test(content) ||
      EffectString.toLowerCase(content) === EffectString.toLowerCase(title)
    )
      continue;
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
    ...(line === '' || isExternalResourceUri(candidate.uri) ? {} : {line: shorten(line, SUMMARY_LINE_CHARACTERS)}),
    ...(why.length === 0 ? {} : {why: EffectArray.join(why, '; ')}),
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

const oneLine = (value: string) => pipe(value, EffectString.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' '), EffectString.trim);
const shorten = (value: string, characters: number) =>
  value.length <= characters ? value : `${pipe(value, EffectString.slice(0, characters - 1))}…`;
