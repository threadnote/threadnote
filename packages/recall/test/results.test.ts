import {describe, expect, it} from 'vitest';
import fc from 'fast-check';
import {RECALL_LOW_CONFIDENCE_NOTE, buildRecallSections, withRefreshingIndexAnswer} from '@threadnote/recall/results';
import {recallReadStateWarnings} from '@threadnote/recall/warning';
import {projectRecallMcpResponse} from '@threadnote/recall/mcp/response';
import {recallOrderingVersion, RECALL_BLEND_RANKER_VERSION, RECALL_RANKER_VERSION} from '@threadnote/recall/rank';

describe('hybrid recall result presentation', () => {
  it('replaces an empty no-answer section while a refresh is queued and keeps found results', () => {
    const confidence = {level: 'no_answer', margin: 0, reason: 'below threshold', score: 0} as const;
    const queued = recallReadStateWarnings({freshness: 'stale', maintenance: 'queued'});
    const empty = {confidence, ranked: [], semanticSection: 'old line'};
    const found = {confidence, ranked: ['hit'], semanticSection: 'hit line'};

    expect(withRefreshingIndexAnswer(empty, queued).semanticSection).not.toBe('old line');
    expect(withRefreshingIndexAnswer(empty, []).semanticSection).toBe('old line');
    expect(withRefreshingIndexAnswer(found, queued)).toBe(found);
  });

  it('shows the closing blend score in MCP details without changing native confidence', () => {
    const query = 'artifact cache disk bundles';
    const body = 'artifact cache releases disk bundles';
    const fields = {title: 'cache', keywords: ['artifact cache'], topic: 'cache disk bundles'};
    const first = 'threadnote://user/me/memories/durable/projects/threadnote/a.md';
    const second = 'threadnote://user/me/memories/durable/projects/threadnote/b.md';
    const third = 'threadnote://user/me/memories/durable/projects/threadnote/c.md';
    const context = {
      query,
      indexedCandidates: [
        {
          uri: first,
          text: 'wood furniture lives beside a house',
          fields: {title: query, keywords: [query], topic: query},
          semantic: 0.96,
        },
        {uri: second, text: query, fields, semantic: 0.96},
        {uri: third, text: body, fields, semantic: 0.96},
      ],
    };
    const native = buildRecallSections([], [], 3, context);
    const blended = buildRecallSections([], [], 3, {
      ...context,
      closingDenseScores: new Map([
        [first, 0.5],
        [second, 0.5],
        [third, 0.5],
      ]),
    });
    expect(blended.ranked).toMatchObject([
      {uri: second, blendScore: 0.5, finalScore: native.ranked[0]?.finalScore},
      {uri: third, finalScore: native.ranked[2]?.finalScore},
      {uri: first, blendScore: 0, finalScore: native.ranked[1]?.finalScore},
    ]);
    expect(blended.confidence?.level).toBe(native.confidence?.level);

    const response = {
      results: blended.ranked,
      confidence: blended.confidence,
      queryExpansions: [],
      rankerVersion: recallOrderingVersion(blended.ranked[0]),
    };
    const nativeMcp = projectRecallMcpResponse({
      results: native.ranked,
      confidence: native.confidence,
      queryExpansions: [],
      rankerVersion: recallOrderingVersion(native.ranked[0]),
    });
    const detailed = projectRecallMcpResponse(response, {explain: true});
    const compact = projectRecallMcpResponse(response);
    expect(detailed.structuredContent.results).toMatchObject([
      {
        uri: second,
        blendScore: 0.5,
        finalScore: native.ranked[0]?.finalScore,
        confidence: nativeMcp.structuredContent.results[0]?.confidence,
      },
      {uri: third, finalScore: native.ranked[2]?.finalScore},
      {uri: first, blendScore: 0, finalScore: native.ranked[1]?.finalScore},
    ]);
    expect(detailed.text).toContain('Body BM25 and dense blend rank: 0.5');
    expect(detailed.text).toContain('Native ranking details');
    expect(detailed.structuredContent.rankerVersion).toBe(RECALL_BLEND_RANKER_VERSION);
    expect(nativeMcp.structuredContent.rankerVersion).toBe(RECALL_RANKER_VERSION);
    expect(compact.structuredContent.results).toMatchObject([{uri: second}, {uri: third}, {uri: first}]);
    expect(compact.structuredContent.results[0]).not.toHaveProperty('blendScore');
  });

  it('surfaces default-threshold semantic matches at the semantic confidence floor', () => {
    const uri = 'threadnote://user/me/memories/durable/projects/threadnote/coupon-proration.md';
    const sections = buildRecallSections([], [], 5, {
      allowSemanticRescue: true,
      indexedCandidates: [
        {
          authority: 'agent_generated',
          fields: {project: 'threadnote', title: 'Coupon proration', topic: 'coupon-proration'},
          kind: 'durable',
          semantic: 0.77,
          status: 'active',
          text: 'For online orders, apply coupons to merchandise before calculating sales tax.',
          timestamp: '2026-10-08T00:00:00.000Z',
          trust: 'inferred',
          uri,
        },
      ],
      minimumScore: 0.3,
      now: new Date('2026-10-08T00:00:00.000Z'),
      project: 'threadnote',
      query: 'Does reducing an invoice with a voucher change what portion incurs duty?',
    });

    expect(sections.ranked).toHaveLength(1);
    expect(sections.ranked[0]?.uri).toBe(uri);
    expect(sections.ranked[0]?.finalScore).toBeGreaterThanOrEqual(0.271);
    expect(sections.ranked[0]?.finalScore).toBeLessThan(0.3);
    expect(sections.ranked[0]?.score).toBeGreaterThan(0);
    expect(sections.ranked[0]?.rankSignals?.semantic).toBe(0.77);
    expect(sections.semanticSection).not.toContain(RECALL_LOW_CONFIDENCE_NOTE);
    expect(sections.semanticSection).toContain('why: similar meaning');
  });

  it('keeps an explicitly configured topical threshold strict for semantic-only candidates', () => {
    const sections = buildRecallSections([], [], 5, {
      indexedCandidates: [
        {
          fields: {project: 'threadnote', title: 'Coupon proration', topic: 'coupon-proration'},
          semantic: 0.77,
          status: 'active',
          text: 'For online orders, apply coupons to merchandise before calculating sales tax.',
          timestamp: '2026-10-08T00:00:00.000Z',
          uri: 'threadnote://user/me/memories/durable/projects/threadnote/coupon-proration.md',
        },
      ],
      minimumScore: 0.3,
      now: new Date('2026-10-08T00:00:00.000Z'),
      project: 'threadnote',
      query: 'Does reducing an invoice with a voucher change what portion incurs duty?',
    });

    expect(sections.ranked).toEqual([]);
    expect(sections.confidence?.level).toBe('no_answer');
  });

  it('preserves the semantic-only rescue band across model scores below the default topical cutoff', () => {
    fc.assert(
      fc.property(fc.integer({max: 84, min: 77}), semanticPercent => {
        const uri = 'threadnote://user/me/memories/durable/projects/threadnote/coupon-proration.md';
        const sections = buildRecallSections([], [], 1, {
          allowSemanticRescue: true,
          indexedCandidates: [
            {
              authority: 'agent_generated',
              fields: {project: 'threadnote', title: 'Coupon proration', topic: 'coupon-proration'},
              kind: 'durable',
              semantic: semanticPercent / 100,
              status: 'active',
              text: 'For online orders, apply coupons to merchandise before calculating sales tax.',
              timestamp: '2026-10-08T00:00:00.000Z',
              trust: 'inferred',
              uri,
            },
          ],
          minimumScore: 0.3,
          now: new Date('2026-10-08T00:00:00.000Z'),
          project: 'threadnote',
          query: 'Does reducing an invoice with a voucher change what portion incurs duty?',
        });

        expect(sections.ranked[0]?.uri).toBe(uri);
        expect(sections.ranked[0]?.finalScore).toBeGreaterThanOrEqual(0.271);
        expect(sections.ranked[0]?.finalScore).toBeLessThan(0.3);
      }),
      {numRuns: 32},
    );
  });
});
