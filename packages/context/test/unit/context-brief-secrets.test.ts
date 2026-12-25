import {Array as EffectArray} from 'effect';
import * as Effect from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {contextBriefMemoryCandidate} from '../../src/memory-evidence.js';
import {assembleContextBriefLogicalResult, planContextBrief} from '../../src/planner.js';
import {projectContextBrief} from '../../src/projector.js';
import type {ContextBriefGraphEvidenceV1} from '../../src/types.js';

const fakeKey = 'AKIAIOSFODNN7EXAMPLE';
const fakePassword = 'hunter2-fake-value';
const fakeToken = 'fake-bearer-token-000000000000';
const keyHeader = '-----BEGIN PRIVATE KEY-----';
const keyEnd = '-----END PRIVATE KEY-----';
const fenced = ['```', 'Invariant: fenced text', '```'];
const codeMark = '[code omitted; read handoff]';
const localPath = '/Users/tester/work/deploy.sh';

const notes = [
  {
    kind: 'durable',
    lines: [`The deploy job reads key ${fakeKey} and password=${fakePassword} at start.`],
    name: 'plain prose',
    shown: ['The deploy job reads key', 'at start.'],
  },
  {
    kind: 'durable',
    lines: [`Applies to: deploy job with key ${fakeKey}`, `Invariant: set password=${fakePassword} before start`],
    name: 'an action card',
    shown: ['deploy job with key', 'before start'],
  },
  {
    kind: 'handoff',
    lines: [
      `task: rotate ${fakeKey} for the deploy job`,
      `decisions: keep password=${fakePassword} in the vault`,
      'next_step: run the deploy script',
    ],
    name: 'continuation fields',
    shown: ['for the deploy job', 'in the vault', 'run the deploy script'],
  },
  {
    kind: 'handoff',
    lines: [`Run ${localPath} with key ${fakeKey} and password=${fakePassword} next.`],
    name: 'plain prose and a local path',
    shown: [localPath, 'with key', 'next.'],
  },
] as const;

describe('Context Brief memory text and credentials', () => {
  it.each([
    ...EffectArray.map(notes, note => ({...note, mode: 'brief' as const})),
    {...notes[2], mode: 'resume' as const},
  ])('hides the key and password of a $kind note with $name in $mode mode', ({kind, lines, mode, name, shown}) => {
    const {candidate, outputs} = projectedNote(kind, lines, mode);
    // The projection shows a card only for an exact code citation, so the candidate is checked too.
    if (name === 'an action card') expect(candidate.actionCard).toBeDefined();
    for (const output of outputs) {
      expect(output).not.toContain(fakeKey);
      expect(output).not.toContain(fakePassword);
      for (const words of shown) expect(output).toContain(words);
    }
  });

  it.each([
    {
      hidden: fakePassword,
      kept: ['blockers: none'],
      lines: ['next_step: log in with this password:', '```', fakePassword, '```', 'blockers: none'],
      name: 'a fenced value after a password label',
    },
    {
      hidden: fakePassword,
      kept: [codeMark],
      lines: ['next_step: log in with this password:', ...fenced, fakePassword],
      name: 'a code block between a password label and its value',
    },
    {
      hidden: fakePassword,
      kept: ['next_step: run the deploy script'],
      lines: ['token:', 'next_step: run the deploy script', '```', fakePassword, '```'],
      name: 'an empty label before a field',
    },
    {
      hidden: fakeToken,
      kept: ['next_step: send'],
      lines: ['next_step: send Bearer', `- ${fakeToken}`],
      name: 'a bearer token on the next list line',
    },
    {
      hidden: Effect.pipe(fakeKey, EffectString.slice(0, 8)),
      kept: ['task: word word'],
      lines: [`task: ${Effect.pipe('word ', EffectString.repeat(36))}${fakeKey} end`],
      name: 'a key that crosses a field limit',
    },
    {
      hidden: fakeKey,
      kept: ['next_step: run the deploy script'],
      lines: ['next_step: run the deploy script'],
      name: 'a key in the topic',
      project: 'ASIAIOSFODNN7EXAMPLE',
      topic: fakeKey,
    },
  ])('reads a handoff with $name from its original lines', ({hidden, kept, lines, project, topic}) => {
    const {outputs} = projectedNote('handoff', lines, 'brief', topic, project);
    for (const output of outputs) {
      expect(output).not.toContain(hidden);
      if (project !== undefined) expect(output).not.toContain(project);
      for (const words of kept) expect(output).toContain(words);
    }
  });

  it.each([
    {
      card: {blockers: `none ${codeMark}`, task: `detect the <secret> ${codeMark}`},
      kind: 'handoff',
      lines: [`task: detect the ${keyHeader}`, '```', keyHeader, 'KEYPART', keyEnd, '```', 'blockers: none', ...fenced],
      name: 'a header in a sentence and a key in a fence',
    },
    {
      card: undefined,
      kind: 'durable',
      lines: [`Applies to: the ${keyHeader}`, '```', keyHeader, 'KEYPART', keyEnd, '```', ...fenced],
      name: 'a header in a sentence and a key in a fence',
    },
    {
      card: {blockers: 'none', task: `rotate ${codeMark}`},
      kind: 'handoff',
      lines: ['task: rotate', '```', keyHeader, '```', 'KEYPART', '```', keyEnd, '```', 'blockers: none'],
      name: 'a key with its marks in two fences',
    },
    {
      card: undefined,
      kind: 'handoff',
      lines: [`task: detect the ${keyEnd} mark`, ...fenced],
      name: 'an end mark that removes its only field',
    },
  ] as const)('keeps the fences of a $kind note with $name', ({card, kind, lines}) => {
    const {candidate} = projectedNote(kind, lines, 'brief');
    expect(candidate.actionCard ?? candidate.continuationCard).toEqual(card);
    expect(candidate.excerpt).not.toContain('KEYPART');
    if (kind === 'handoff') expect(candidate.excerpt).not.toContain('fenced text');
  });

  it('shows no action card line that is inside a key', () => {
    const lines = ['Applies to: deploy', 'Invariant: FAKEKEYPARTONE', 'FAKEKEYPARTTWO', '-----END PRIVATE KEY-----'];
    const {outputs} = projectedNote('durable', [...lines, 'The deploy job reads it at start.'], 'brief');
    for (const output of outputs) {
      expect(output).not.toContain('FAKEKEYPARTONE');
      expect(output).toContain('The deploy job reads it at start.');
    }
  });

  it('shows no part of a key that crosses the excerpt limit', () => {
    const lead = Effect.pipe('word ', EffectString.repeat(45));
    const {outputs} = projectedNote('durable', [`${lead}${fakeKey} end`], 'brief');
    for (const output of outputs) {
      expect(output).toContain('word word');
      expect(output).not.toContain(Effect.pipe(fakeKey, EffectString.slice(0, 8)));
    }
  });
});

function projectedNote(
  kind: 'durable' | 'handoff',
  lines: readonly string[],
  mode: 'brief' | 'resume',
  topic = 'secrets',
  project?: string,
) {
  const uri = `threadnote://user/tester/memories/${kind === 'durable' ? 'durable/projects' : 'handoffs/active'}/synthetic/secrets.md`;
  const record = parseMemoryDocument(
    uri,
    EffectArray.join(
      [
        'MEMORY',
        `kind: ${kind}`,
        'status: active',
        `topic: ${topic}`,
        ...(project === undefined ? [] : [`project: ${project}`]),
        `schema_version: ${MEMORY_SCHEMA_VERSION}`,
        '',
        ...lines,
      ],
      '\n',
    ),
  )!;
  const graph: ContextBriefGraphEvidenceV1 = {
    cards: [],
    contracts: [],
    coverage: {complete: true, consideredRepositories: 0, readyRepositories: 0, requestedRepositories: 0, states: {}},
    gaps: [],
    resolvedSnapshots: [],
    trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
    warnings: [],
  };
  const candidate = contextBriefMemoryCandidate(record, 0, undefined);
  const logical = assembleContextBriefLogicalResult({
    graph,
    memory: {
      candidates: [candidate],
      consideredCandidates: 1,
      gaps: [],
      trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
    },
    observedAt: '2026-12-24T00:00:00.000Z',
    plan: planContextBrief({
      budgetTokens: 1500,
      mode,
      scope: {callerCwd: '/synthetic/repository', kind: 'repository'},
      task: 'Rotate the deploy job secrets',
    }),
  });
  const projected = projectContextBrief(logical, 1500, 'dual');
  return {
    candidate,
    outputs: [projected.text, JSON.stringify(projected.structuredContent), JSON.stringify(candidate)],
  };
}
