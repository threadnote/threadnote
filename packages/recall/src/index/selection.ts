import {Array as EffectArray} from 'effect';
import {Effect, Predicate} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {boundedRecallPhysicalCandidateLimit} from './query.js';
import {
  normalizeRecallProject,
  recallEligibilityPolicyRestrictsCandidates,
  type RecallEligibilityPolicy,
} from '../eligibility.js';
import {recallEligibilityPredicate} from './eligibility.js';
import {
  POSTING_BM25_LENGTH_NORMALIZATION,
  POSTING_BM25_SATURATION,
  POSTING_IDENTIFIER_WEIGHT,
  postingInverseDocumentFrequency,
} from './lexical.js';
import {
  combineRecallSqlPredicates,
  recallIdentityUriScopePredicate,
  recallUriScopePredicate,
  recallWorkspaceScopePredicate,
  type RecallSqlPredicate,
  type RecallWorkspaceScopeMode,
} from './scope.js';
import type {RecallCorpusStatistics} from '../rank.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export interface RecallDocumentSampleRow {
  readonly candidate_json: string;
  readonly id: number;
  readonly uri: string;
}

export interface RecallPostingSelectionRow {
  readonly document_id: number;
  readonly document_length: number;
  readonly field_weight: number;
  readonly term: string;
  readonly term_frequency: number;
  readonly uri: string;
}

interface RecallRecentDocumentRow extends RecallDocumentSampleRow {
  readonly logical_key: string;
  readonly recorded_at: string;
}

const RECALL_RECENCY_MAX_PAGES_PER_TERM = 4;

export function normalizedRecallRecordedAt(timestamp: string | undefined): string | null {
  const parsed = timestamp ? Date.parse(timestamp) : Number.NaN;
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function selectRecallDocumentRows(
  sql: SqlClient.SqlClient,
  column: 'id' | 'uri',
  values: readonly (number | string)[],
) {
  return Effect.gen(function* () {
    const rows: RecallDocumentSampleRow[] = [];
    for (let index = 0; index < values.length; index += 400) {
      const batch = values.slice(index, index + 400);
      rows.push(
        ...(yield* sql<RecallDocumentSampleRow>`
          SELECT id, uri, candidate_json FROM documents WHERE ${sql.in(column, batch)}
        `),
      );
    }
    return rows;
  });
}

/** Exact indexed lookup for bounded stable memory aliases; URI authorization stays in SQL. */
export function selectRecallDocumentRowsByMemoryIds(
  sql: SqlClient.SqlClient,
  memoryIds: readonly string[],
  allowedUriScopes: readonly string[] | undefined,
  eligibility: RecallEligibilityPolicy | undefined,
  rowLimit?: number,
) {
  return Effect.gen(function* () {
    const rows: RecallDocumentSampleRow[] = [];
    const scope = combineRecallSqlPredicates(
      recallIdentityUriScopePredicate('d', allowedUriScopes),
      recallEligibilityPredicate('d', eligibility),
    );
    for (let index = 0; index < memoryIds.length; index += 400) {
      const batch = memoryIds.slice(index, index + 400);
      const parameters = EffectArray.join(
        EffectArray.map(batch, () => '?'),
        ', ',
      );
      rows.push(
        ...(yield* sql.unsafe<RecallDocumentSampleRow>(
          `SELECT d.id, d.uri, d.candidate_json
           FROM documents AS d
           WHERE ${scope.sql}
             AND d.memory_id IN (${parameters})
           ORDER BY d.uri${rowLimit === undefined ? '' : ' LIMIT ?'}`,
          [...scope.params, ...batch, ...(rowLimit === undefined ? [] : [rowLimit - rows.length])],
        )),
      );
      if (rowLimit !== undefined && rows.length >= rowLimit) break;
    }
    return rows;
  });
}

export function selectTopRecallPostingsByTerms(
  sql: SqlClient.SqlClient,
  terms: readonly string[],
  allowedUriScopes: readonly string[] | undefined,
  eligibility: RecallEligibilityPolicy | undefined,
  project: string | undefined,
  workspaceScope: string | undefined,
  workspaceScopeMode: RecallWorkspaceScopeMode | undefined,
  postingPoolLimit: number,
  corpusStatistics: RecallCorpusStatistics,
  globalCorpusStatistics?: RecallCorpusStatistics & {readonly physicalDocumentCount: number},
) {
  if (terms.length === 0) return Effect.succeed<readonly RecallPostingSelectionRow[]>([]);
  const uriScope = recallUriScopePredicate('d', allowedUriScopes);
  const workspace = recallWorkspaceScopePredicate('d', workspaceScope, workspaceScopeMode);
  const scope = combineRecallSqlPredicates(
    uriScope,
    recallEligibilityPredicate('d', eligibility),
    recallProjectPredicate('d', project),
    workspace,
  );
  const queryTermValues = EffectArray.join(
    EffectArray.map(terms, () => '(?, ?)'),
    ', ',
  );
  const queryTermParameters = EffectArray.flatMap(terms, term => [
    term,
    postingInverseDocumentFrequency(term, corpusStatistics),
  ]);
  // A logical frequency can hide physical aliases. Bound their worst-case
  // contribution before preferring term lookups to an authorized URI scan.
  // Missing evidence preserves the existing narrow-scope access plan.
  const termRowsBound = boundedRecallTermPostingRows(terms, globalCorpusStatistics);
  const postingsFirst =
    workspaceScopeMode === 'sibling' ||
    (uriScope.restricted &&
      termRowsBound !== undefined &&
      Number.isSafeInteger(corpusStatistics.documentCount) &&
      corpusStatistics.documentCount >= 0 &&
      termRowsBound <= corpusStatistics.documentCount);
  const indexHint =
    uriScope.restricted && !postingsFirst
      ? ' INDEXED BY documents_uri'
      : !uriScope.restricted && workspace.restricted
        ? ' INDEXED BY documents_workspace_scope_uri'
        : '';
  const fromClause =
    scope.restricted && !postingsFirst
      ? `documents AS d${indexHint}
       INNER JOIN postings AS p ON p.document_id = d.id
       INNER JOIN query_terms AS q ON q.term = p.term`
      : `query_terms AS q
       INNER JOIN postings AS p ON p.term = q.term
       INNER JOIN documents AS d ON d.id = p.document_id`;
  return sql.unsafe<RecallPostingSelectionRow>(
    `WITH query_terms(term, inverse_document_frequency) AS (
       VALUES ${queryTermValues}
     ),
     scored AS (
       SELECT
         p.term,
         p.document_id,
         p.field_weight,
         p.term_frequency,
         d.document_length,
         d.uri,
         (
           q.inverse_document_frequency * (
             (CAST(p.term_frequency AS REAL) * ?)
             / (
               CAST(p.term_frequency AS REAL)
               + ? * (
                 ?
                 + ? * (CAST(d.document_length AS REAL) / ?)
               )
             )
           )
           + CAST(p.field_weight AS REAL) / ?
         ) AS score
       FROM ${fromClause}
       WHERE ${scope.sql}
     ),
     ranked AS (
       SELECT
         term,
         document_id,
         field_weight,
         term_frequency,
         document_length,
         uri,
         ROW_NUMBER() OVER (
           PARTITION BY term
           ORDER BY score DESC, field_weight DESC, uri ASC
         ) AS term_rank
       FROM scored
     )
     SELECT term, document_id, field_weight, term_frequency, document_length, uri
     FROM ranked
     WHERE term_rank <= ?
     ORDER BY term ASC, term_rank ASC`,
    [
      ...queryTermParameters,
      POSTING_BM25_SATURATION + 1,
      POSTING_BM25_SATURATION,
      1 - POSTING_BM25_LENGTH_NORMALIZATION,
      POSTING_BM25_LENGTH_NORMALIZATION,
      Math.max(1, corpusStatistics.averageDocumentLength),
      POSTING_IDENTIFIER_WEIGHT,
      ...scope.params,
      postingPoolLimit,
    ],
  );
}

function boundedRecallTermPostingRows(
  terms: readonly string[],
  statistics: (RecallCorpusStatistics & {readonly physicalDocumentCount: number}) | undefined,
): number | undefined {
  if (
    statistics === undefined ||
    !Number.isSafeInteger(statistics.documentCount) ||
    statistics.documentCount < 0 ||
    !Number.isSafeInteger(statistics.physicalDocumentCount) ||
    statistics.physicalDocumentCount < statistics.documentCount
  )
    return undefined;
  const aliases = statistics.physicalDocumentCount - statistics.documentCount;
  let bound = 0;
  for (const term of terms) {
    const frequency = statistics.documentFrequency[term];
    if (!Number.isSafeInteger(frequency) || frequency < 0 || frequency > statistics.documentCount) return undefined;
    bound += frequency + aliases;
    if (!Number.isSafeInteger(bound)) return undefined;
  }
  return bound;
}

/**
 * Bounded lexical admission lane ordered by canonical memory timestamp. URI,
 * project, authority, and workspace predicates are applied before LIMIT; file
 * mtimes never participate in temporal recall. Each selected term reads at
 * most four `limit`-sized pages, paging only when aliases leave too few
 * distinct logical candidates for the protected reserve.
 */
export function selectRecallRecentTopicalDocuments(
  sql: SqlClient.SqlClient,
  terms: readonly string[],
  options: {
    readonly allowedUriScopes?: readonly string[];
    readonly eligibility?: RecallEligibilityPolicy;
    readonly limit: number;
    readonly minimumLogicalCandidates: number;
    readonly project?: string;
    readonly workspaceScope?: string;
    readonly workspaceScopeMode?: RecallWorkspaceScopeMode;
  },
) {
  const limit = Math.max(0, Math.floor(options.limit));
  if (limit === 0 || terms.length === 0) return Effect.succeed<readonly RecallDocumentSampleRow[]>([]);
  const scope = combineRecallSqlPredicates(
    recallUriScopePredicate('d', options.allowedUriScopes),
    recallEligibilityPredicate('d', options.eligibility),
    recallProjectPredicate('d', options.project),
    recallWorkspaceScopePredicate('d', options.workspaceScope, options.workspaceScopeMode),
  );
  const minimumLogicalCandidates = Math.min(limit, Math.max(1, Math.floor(options.minimumLogicalCandidates)));
  return Effect.gen(function* () {
    const selected: RecallRecentDocumentRow[] = [];
    for (const term of terms) {
      const termRows: RecallRecentDocumentRow[] = [];
      const logicalKeys = new Set<string>();
      for (let page = 0; page < RECALL_RECENCY_MAX_PAGES_PER_TERM; page += 1) {
        const rows = yield* sql.unsafe<RecallRecentDocumentRow>(
          `SELECT d.id, d.uri, d.candidate_json, d.logical_key, d.recorded_at
           FROM postings AS p
           CROSS JOIN documents AS d ON d.id = p.document_id
           WHERE p.term = ?
             AND d.recorded_at IS NOT NULL
             AND ${scope.sql}
           ORDER BY d.recorded_at DESC, d.uri ASC
           LIMIT ? OFFSET ?`,
          [term, ...scope.params, limit, page * limit],
        );
        termRows.push(...rows);
        EffectArray.forEach(rows, row => logicalKeys.add(row.logical_key));
        if (rows.length < limit || logicalKeys.size >= minimumLogicalCandidates) break;
      }
      // Keep physical aliases in the bounded pool so the ordinary logical
      // deduplicator can retain authorized equivalent URIs.
      selected.push(...termRows);
    }
    return selected;
  });
}

export function recallProjectMatches(project: string | undefined, candidateProject: string | undefined): boolean {
  const normalizedProject = Effect2.pipe(
    project,
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
  );
  return (
    !normalizedProject ||
    Effect2.pipe(
      candidateProject,
      effectOptionalString =>
        effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
      effectOptionalString =>
        effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
    ) === normalizedProject
  );
}

export function recallProjectPredicate(alias: string, project: string | undefined): RecallSqlPredicate {
  const normalizedProject = Effect2.pipe(
    project,
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
  );
  return normalizedProject
    ? {params: [normalizedProject], restricted: true, sql: `${alias}.project = ?`}
    : {params: [], restricted: false, sql: '1 = 1'};
}

export function selectRecallDocumentSample(
  sql: SqlClient.SqlClient,
  options: {
    readonly allowedUriScopes?: readonly string[];
    readonly eligibility?: RecallEligibilityPolicy;
    readonly limit?: number;
    readonly project?: string;
    readonly workspaceScope?: string;
    readonly workspaceScopeMode?: RecallWorkspaceScopeMode;
  },
) {
  const normalizedLimit = options.limit === undefined ? undefined : Math.max(0, Math.floor(options.limit));
  if (normalizedLimit === 0) return Effect.succeed<readonly RecallDocumentSampleRow[]>([]);
  const scope = combineRecallSqlPredicates(
    recallUriScopePredicate('d', options.allowedUriScopes),
    recallEligibilityPredicate('d', options.eligibility),
    recallProjectPredicate('d', options.project),
    recallWorkspaceScopePredicate('d', options.workspaceScope, options.workspaceScopeMode),
  );
  const physicalLimit =
    normalizedLimit === undefined ? undefined : boundedRecallPhysicalCandidateLimit(normalizedLimit);
  const bounded = physicalLimit === undefined ? '' : ' LIMIT ?';
  const order = normalizedLimit === undefined ? 'd.uri' : 'd.source_modified_at DESC, d.uri';
  return sql.unsafe<RecallDocumentSampleRow>(
    `SELECT d.id, d.uri, d.candidate_json
     FROM documents AS d
     WHERE ${scope.sql}
     ORDER BY ${order}${bounded}`,
    [...scope.params, ...(physicalLimit === undefined ? [] : [physicalLimit])],
  );
}

/** Cheaply reject an empty project/workspace lane before scoring its query postings. */
export function recallSelectionHasDocuments(
  sql: SqlClient.SqlClient,
  options: {
    readonly allowedUriScopes?: readonly string[];
    readonly eligibility?: RecallEligibilityPolicy;
    readonly project?: string;
    readonly workspaceScope?: string;
    readonly workspaceScopeMode?: RecallWorkspaceScopeMode;
  },
) {
  const scope = combineRecallSqlPredicates(
    recallUriScopePredicate('d', options.allowedUriScopes),
    recallEligibilityPredicate('d', options.eligibility),
    recallProjectPredicate('d', options.project),
    recallWorkspaceScopePredicate('d', options.workspaceScope, options.workspaceScopeMode),
  );
  return sql
    .unsafe<{readonly present: number}>(
      `SELECT 1 AS present FROM documents AS d WHERE ${scope.sql} LIMIT 1`,
      scope.params,
    )
    .pipe(Effect.map(rows => rows.length > 0));
}

// The index path reads each eligible row in random order and sorts them; the default path walks documents_logical_key.
// In the worst measured case (keys in row order, small rows) they cost the same when 20% of the documents are eligible.
const PREFERENCE_INDEX_MAX_ELIGIBLE_SHARE = 1 / 8;

/** Reads at most the allowed share of a covering project index to decide if the eligible documents are few. */
function recallProjectSelectionIsSmall(
  sql: SqlClient.SqlClient,
  eligibility: RecallEligibilityPolicy | undefined,
  documentCount: number,
) {
  // For approved-authoritative reads SQLite selects the authority index instead.
  if (eligibility?.kind !== 'candidate-policy' || eligibility.authority !== 'any') return Effect.succeed(false);
  const {projects} = eligibility;
  if (projects.mode !== 'projectless-only' && projects.mode !== 'allow-projects-and-projectless')
    return Effect.succeed(false);
  const names =
    projects.mode === 'projectless-only'
      ? []
      : EffectArray.filter(EffectArray.map(projects.projects, normalizeRecallProject), Predicate.isNotUndefined);
  // SQLite scans the full index for an empty IN list.
  const selected =
    names.length === 0
      ? 'd.project IS NULL'
      : `(d.project IS NULL OR d.project IN (${EffectArray.join(
          EffectArray.map(names, () => '?'),
          ', ',
        )}))`;
  return sql
    .unsafe(`SELECT 1 FROM documents AS d WHERE ${selected} LIMIT 1 OFFSET ?`, [
      ...names,
      Math.floor(documentCount * PREFERENCE_INDEX_MAX_ELIGIBLE_SHARE),
    ])
    .pipe(Effect.map(rows => rows.length === 0));
}

export function selectRecallQueryTermStatistics(
  sql: SqlClient.SqlClient,
  terms: readonly string[],
  corpusStatistics: RecallCorpusStatistics,
  options: {
    readonly allowedUriScopes?: readonly string[];
    readonly eligibility?: RecallEligibilityPolicy;
    readonly project?: string;
    readonly workspaceScope?: string;
    readonly workspaceScopeMode?: RecallWorkspaceScopeMode;
  },
) {
  if (
    (!options.allowedUriScopes || options.allowedUriScopes.length === 0) &&
    !recallEligibilityPolicyRestrictsCandidates(options.eligibility) &&
    options.project === undefined &&
    options.workspaceScope === undefined
  ) {
    return Effect.succeed<RecallCorpusStatistics>(corpusStatistics);
  }
  return Effect.gen(function* () {
    const uriScope = recallUriScopePredicate('d', options.allowedUriScopes);
    const workspace = recallWorkspaceScopePredicate('d', options.workspaceScope, options.workspaceScopeMode);
    const scope = combineRecallSqlPredicates(
      uriScope,
      recallEligibilityPredicate('d', options.eligibility),
      recallProjectPredicate('d', options.project),
      workspace,
    );
    const indexHint = uriScope.restricted
      ? ' INDEXED BY documents_uri'
      : workspace.restricted
        ? ' INDEXED BY documents_workspace_scope_uri'
        : '';
    const usePreferenceIndex =
      !uriScope.restricted &&
      !workspace.restricted &&
      options.project === undefined &&
      (yield* recallProjectSelectionIsSmall(sql, options.eligibility, corpusStatistics.documentCount));
    const aggregateScope = usePreferenceIndex
      ? recallEligibilityPredicate('d', options.eligibility, undefined, true)
      : scope;
    const aggregateRows = yield* sql.unsafe<{
      readonly document_count: number;
      readonly total_document_length: number;
    }>(
      `SELECT COUNT(*) AS document_count, COALESCE(SUM(document_length), 0) AS total_document_length
       FROM (
         SELECT d.logical_key, MAX(d.document_length) AS document_length
         FROM documents AS d${indexHint}
         WHERE ${aggregateScope.sql}
         GROUP BY d.logical_key
       )`,
      aggregateScope.params,
    );
    // A URI range hint prevents rowid lookup from a matching term posting and
    // can rescan the authorized range for each match. Keep authorization in
    // WHERE while allowing that lookup; retain workspace-only access plans.
    const frequencyIndexHint = uriScope.restricted ? '' : indexHint;
    const frequencies: Array<{readonly document_frequency: number; readonly term: string}> = [];
    for (let index = 0; index < terms.length; index += 300) {
      const batch = terms.slice(index, index + 300);
      frequencies.push(
        ...(yield* sql.unsafe<{readonly document_frequency: number; readonly term: string}>(
          `SELECT p.term, COUNT(DISTINCT d.logical_key) AS document_frequency
           FROM documents AS d${frequencyIndexHint}
           INNER JOIN postings AS p ON p.document_id = d.id
           WHERE p.term IN (${EffectArray.join(
             EffectArray.map(batch, () => '?'),
             ', ',
           )})
             AND ${scope.sql}
           GROUP BY p.term`,
          [...batch, ...scope.params],
        )),
      );
    }
    const documentCount = aggregateRows[0]?.document_count ?? 0;
    const totalDocumentLength = aggregateRows[0]?.total_document_length ?? 0;
    return {
      averageDocumentLength: documentCount === 0 ? 1 : totalDocumentLength / documentCount,
      documentCount,
      documentFrequency: EffectRecord.fromEntries(
        EffectArray.map(frequencies, row => [row.term, row.document_frequency]),
      ),
      totalDocumentLength,
    } satisfies RecallCorpusStatistics;
  });
}

/** Conservative proof that the topical query returned every possible logical match. */
export function recallQuerySelectionIsExhaustive(input: {
  readonly candidateDecodeLimit: number;
  readonly deduplicatedCandidateCount: number;
  readonly documentFrequency: Readonly<Record<string, number>>;
  readonly indexedQueryTerms: readonly string[];
  readonly postingPoolLimit: number;
  readonly postingTerms: readonly string[];
  readonly queryTerms: readonly string[];
  readonly rankedDocumentCount: number;
  readonly resultLimit: number;
}): boolean {
  const postingCountByTerm = new Map<string, number>();
  for (const term of input.postingTerms) postingCountByTerm.set(term, (postingCountByTerm.get(term) ?? 0) + 1);
  const indexedTermsWithPostings = EffectArray.filter(
    input.indexedQueryTerms,
    term => (input.documentFrequency[term] ?? 0) > 0,
  );
  return (
    input.queryTerms.length === indexedTermsWithPostings.length &&
    EffectArray.every(input.queryTerms, term => (postingCountByTerm.get(term) ?? 0) < input.postingPoolLimit) &&
    input.rankedDocumentCount <= input.candidateDecodeLimit &&
    input.deduplicatedCandidateCount <= input.resultLimit
  );
}
