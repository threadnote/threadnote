import {Array as EffectArray} from 'effect';
import {Effect} from 'effect';
import {inspectCodeGraphImpactIsolated} from '@threadnote/graph/isolated/impact_query';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {CommandExecutor} from '@threadnote/platform/command';
import {writeFinalCliOutput} from '../effect/cli/output.js';
import {SystemInfo} from '@threadnote/platform/system';
import {guidanceSourceUrisForChangedPaths} from '../guidance/index.js';
import {readActiveProjectMemoryRecords} from '../memory/maintenance/records.js';
import {buildContextHealthReport} from '@threadnote/context/health';
import {collectContextHealth} from '../memory/context/health_commands.js';
import type {MemoryRecord} from '@threadnote/memory/document';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {citedDocumentCitationUris, selectContextCheckGraphImpact} from './graph_impact.js';
import {
  buildContextCheckReport,
  projectContextCheckReportSarif,
  type ContextCheckReportV2,
} from '@threadnote/context/check';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {Option as EffectOption} from 'effect';

export interface ContextCheckOptions {
  readonly base?: string;
  readonly format?: 'json' | 'sarif' | 'text';
  readonly json?: boolean;
  readonly project: string;
  readonly sarif?: boolean;
}

/** Path-scoped CI checks do not imply coverage of uncited memories or transitive dependencies. */
export const runContextCheck = Effect.fn('contextCheck.command')(function* (
  config: RuntimeConfig,
  options: ContextCheckOptions,
) {
  const system = yield* SystemInfo;
  const project = Effect2.pipe(options.project, EffectString.trim);
  const formats = new Set([
    ...(options.format === undefined ? [] : [options.format]),
    ...(options.json === true ? (['json'] as const) : []),
    ...(options.sarif === true ? (['sarif'] as const) : []),
  ]);
  const format = formats.size === 0 ? 'text' : [...formats][0];
  const invalid = project.length === 0 || formats.size > 1;
  const {affectedNotes, report} = invalid
    ? unavailableReport(project, 'invalid')
    : yield* checkRepository(config, project, options.base ?? 'HEAD', system.currentDirectory(), {
        namesNotes: format === 'text' && !runsInCi(system.environment()),
      });
  const output =
    format === 'sarif'
      ? JSON.stringify(projectContextCheckReportSarif(report))
      : format === 'json'
        ? JSON.stringify(report)
        : renderContextCheck(report, affectedNotes);
  yield* writeFinalCliOutput(output);
  yield* Effect.sync(() => system.setExitCode(report.exitCode));
});

const checkRepository = Effect.fn('contextCheck.repository')(function* (
  config: RuntimeConfig,
  project: string,
  base: string,
  cwd: string,
  options: {readonly namesNotes: boolean},
) {
  const selection = yield* changedRepositoryPaths(cwd, base).pipe(Effect.option);
  if (selection._tag === 'None') return unavailableReport(project, 'changed-path-evidence-unavailable');
  const {baseCommit, paths, repositoryId, repoRoot, caseMode} = selection.value;
  return yield* Effect.gen(function* () {
    const records = yield* readActiveProjectMemoryRecords(config, project);
    // Invalid citation headers cannot prove absence from this change's scope.
    if (paths.length > 0 && EffectArray.some(records, record => (record.metadata.citationErrors?.length ?? 0) > 0)) {
      return unavailableReport(project, 'affected-memory-evidence-unavailable');
    }
    const guidanceUris: readonly string[] = yield* guidanceSourceUrisForChangedPaths(config, project, repoRoot, paths);
    const direct = selectAffectedMemories(records, repositoryId, paths, caseMode);
    const directlyAffected = [
      ...new Map(
        EffectArray.map(
          [
            ...direct,
            ...EffectArray.filter(
              records,
              (record, __effectArrayIndex) => __effectArrayIndex in records && guidanceUris.includes(record.uri),
            ),
          ],
          record => [record.uri, record],
        ),
      ).values(),
    ];
    const directlyAffectedMemoryUris = [
      ...new Set([...EffectArray.map(directlyAffected, record => record.uri), ...guidanceUris]),
    ].sort();
    const graph = yield* CodeGraphQueryService;
    // With the code graph off, only the memories that cite a changed path are affected.
    const noImpact = paths.length === 0 || !codeGraphEnabled(config);
    const graphStatus = noImpact
      ? undefined
      : yield* graph.status(config.agentContextHome, repoRoot, {observeWorktree: true, requestMaintenance: false}).pipe(
          Effect.option,
          Effect.map(option => (option._tag === 'Some' ? option.value : undefined)),
        );
    const impactResult = noImpact
      ? undefined
      : graphStatus?.freshness !== 'current' || graphStatus.stale || graphStatus.readySnapshot === undefined
        ? undefined
        : yield* inspectCodeGraphImpactIsolated({
            baseCommit,
            cwd: repoRoot,
            depth: 8,
            edgeLimit: 500,
            nodeLimit: 200,
            query: 'changed paths',
            seedQueries: paths,
            threadnoteHome: config.agentContextHome,
          }).pipe(
            Effect.option,
            Effect.map(option => (option._tag === 'Some' ? option.value : undefined)),
          );
    const graphSelection =
      paths.length === 0 ? selection : yield* changedRepositoryPaths(cwd, base).pipe(Effect.option);
    if (graphSelection._tag === 'None' || !sameChangedPathSelection(selection.value, graphSelection.value)) {
      return unavailableReport(project, 'changed-path-evidence-unavailable');
    }
    const finalGraphStatus =
      impactResult === undefined
        ? undefined
        : yield* graph
            .status(config.agentContextHome, repoRoot, {observeWorktree: true, requestMaintenance: false})
            .pipe(
              Effect.option,
              Effect.map(option => (option._tag === 'Some' ? option.value : undefined)),
            );
    const impact = noImpact
      ? ({captureAdvisoryIds: [], impactedMemoryUris: [], status: 'complete'} as const)
      : impactResult === undefined
        ? ({reason: 'graph-impact-evidence-unavailable', status: 'unknown'} as const)
        : !contextCheckReadFenceIntact(
              selection.value,
              graphSelection.value,
              impactResult.snapshot.id,
              finalGraphStatus,
            )
          ? ({reason: 'graph-impact-evidence-incomplete', status: 'unknown'} as const)
          : selectContextCheckGraphImpact(impactResult, records, repositoryId, paths, directlyAffectedMemoryUris);
    const graphImpactedMemoryUris = impact.status === 'complete' ? impact.impactedMemoryUris : [];
    const affectedMemoryUris = [...new Set([...directlyAffectedMemoryUris, ...graphImpactedMemoryUris])].sort();
    const healthReport = yield* collectContextHealth(config, project, records, repoRoot, {
      includeCitationCoverageFindings: true,
      includeFindingCategories: ['candidate-contradiction', 'relation-target-conflicted'],
      includeFindingUris: affectedMemoryUris,
    });
    const finalSelection = yield* changedRepositoryPaths(cwd, base).pipe(Effect.option);
    if (finalSelection._tag === 'None' || !sameChangedPathSelection(selection.value, finalSelection.value)) {
      return unavailableReport(project, 'changed-path-evidence-unavailable');
    }
    const report = buildContextCheckReport({
      healthReport,
      selection: {
        affectedMemoryUris,
        captureAdvisoryIds: impact.status === 'complete' ? impact.captureAdvisoryIds : [],
        changedPaths: paths,
        citedDocumentCitationUris: citedDocumentCitationUris(records, repositoryId, affectedMemoryUris),
        ...(impact.status === 'unknown' ? {evidenceReason: impact.reason} : {}),
        graphImpactedMemoryUris,
        status: 'available',
      },
    });
    const affectedNotes = EffectArray.map(options.namesNotes ? affectedMemoryUris : [], uri => {
      const cited = EffectArray.filter(records, record => record.uri === uri);
      return {
        changedPaths: EffectArray.filter(
          paths,
          path => selectAffectedMemories(cited, repositoryId, [path], caseMode).length > 0,
        ),
        uri,
      };
    });
    return {affectedNotes, report};
  }).pipe(Effect.orElseSucceed(() => unavailableReport(project, 'affected-memory-evidence-unavailable')));
});

interface AffectedNote {
  readonly changedPaths: readonly string[];
  readonly uri: string;
}

/** `CI` is common to most providers. Azure Pipelines, Jenkins and TeamCity set these other names. */
const CI_VARIABLES = ['CI', 'TF_BUILD', 'JENKINS_URL', 'TEAMCITY_VERSION'] as const;

/** A CI log can be public, so the text names no note and no file there. JSON and SARIF never name them. */
export const runsInCi = (environment: Readonly<Record<string, string | undefined>>): boolean =>
  EffectArray.some(CI_VARIABLES, name => !['', 'false'].includes(environment[name] ?? ''));

/** Repository identity is essential: an equal path in another repository is unrelated. */
export function selectAffectedMemories(
  records: readonly MemoryRecord[],
  repositoryId: string,
  changedPaths: readonly string[],
  caseMode: 'insensitive' | 'sensitive' = 'sensitive',
): readonly MemoryRecord[] {
  const pathKey = (value: string) =>
    caseMode === 'insensitive' ? Effect2.pipe(value, EffectString.toLowerCase) : value;
  const paths = new Set(EffectArray.map(changedPaths, pathKey));
  return EffectArray.filter(
    records,
    (record, __effectArrayIndex) =>
      __effectArrayIndex in records &&
      Boolean(
        EffectOption.getOrUndefined(
          EffectOption.map(EffectOption.fromNullishOr(record.metadata.codeCitations), __effectArrayReceiver =>
            EffectArray.some(
              __effectArrayReceiver,
              __effectArrayValue =>
                !!(citation => citation.repositoryId === repositoryId && paths.has(pathKey(citation.path)))(
                  __effectArrayValue,
                ),
            ),
          ),
        ),
      ),
  );
}

/** Tracked paths that differ from a commit, and untracked paths, in stable order. A failed or too large read fails. */
export const readChangedPaths = Effect.fn('contextCheck.readChangedPaths')(function* <E, R>(
  git: (args: readonly string[]) => Effect.Effect<string, E, R>,
  commit: string,
  diffOptions: readonly string[] = [],
) {
  const [tracked, untracked] = yield* Effect.all(
    [
      // Disabling rename detection includes both deleted and added paths, preserving old citations.
      git(['diff', '--no-ext-diff', '--no-renames', ...diffOptions, '--name-only', '-z', commit, '--']),
      git(['ls-files', '--others', '--exclude-standard', '-z']),
    ],
    {concurrency: 2},
  );
  return [
    ...new Set(EffectArray.filter(EffectString.split('\0')(`${tracked}\0${untracked}`), EffectString.isNonEmpty)),
  ].sort();
});

export const changedRepositoryPaths = Effect.fn('contextCheck.changedPaths')(function* (cwd: string, base: string) {
  const repository = yield* resolveRepositoryIdentity(cwd);
  const command = yield* CommandExecutor;
  const bounded = {cwd: repository.repoRoot, maxOutputBytes: 1_048_576, timeoutMs: 30_000};
  const verified = yield* command.execute(
    'git',
    ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`],
    bounded,
  );
  const commit = Effect2.pipe(verified.stdout, EffectString.trim);
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit)) return yield* Effect.fail('invalid-base');
  return {
    baseCommit: commit,
    paths: yield* readChangedPaths(
      args => Effect.map(command.execute('git', args, bounded), result => result.stdout),
      commit,
    ),
    repositoryId: repository.repositoryId,
    repoRoot: repository.repoRoot,
    caseMode: repository.caseMode,
  };
});

export function sameChangedPathSelection(
  left: {
    readonly baseCommit: string;
    readonly caseMode: 'insensitive' | 'sensitive';
    readonly paths: readonly string[];
    readonly repositoryId: string;
    readonly repoRoot: string;
  },
  right: {
    readonly baseCommit: string;
    readonly caseMode: 'insensitive' | 'sensitive';
    readonly paths: readonly string[];
    readonly repositoryId: string;
    readonly repoRoot: string;
  },
): boolean {
  return (
    left.baseCommit === right.baseCommit &&
    left.caseMode === right.caseMode &&
    left.repositoryId === right.repositoryId &&
    left.repoRoot === right.repoRoot &&
    left.paths.length === right.paths.length &&
    EffectArray.every(left.paths, (path, index) => path === right.paths[index])
  );
}

export function contextCheckReadFenceIntact(
  initial: Parameters<typeof sameChangedPathSelection>[0],
  finalSelection: Parameters<typeof sameChangedPathSelection>[1] | undefined,
  impactSnapshotId: string,
  finalGraphStatus:
    | {
        readonly freshness: 'current' | 'deferred' | 'stale';
        readonly readySnapshot?: {readonly id: string};
        readonly stale: boolean;
      }
    | undefined,
): boolean {
  return (
    finalSelection !== undefined &&
    sameChangedPathSelection(initial, finalSelection) &&
    finalGraphStatus?.freshness === 'current' &&
    !finalGraphStatus.stale &&
    finalGraphStatus.readySnapshot?.id === impactSnapshotId
  );
}

function renderContextCheck(report: ContextCheckReportV2, affectedNotes: readonly AffectedNote[]): string {
  const lines = [
    `Context check: ${report.exitClassification}; ${report.findings.length} finding(s), ${report.omittedFindings} omitted.`,
    ...EffectArray.map(
      report.findings,
      finding =>
        `- ${finding.severity} ${finding.category}: ${finding.affectedMemoryCount} affected memory record(s) ` +
        `[${finding.fingerprint}]`,
    ),
  ];
  if (affectedNotes.length > 0) {
    lines.push('Affected notes:');
    for (const note of affectedNotes) {
      lines.push(
        note.changedPaths.length === 0
          ? `- ${note.uri}`
          : `- ${note.uri} cites changed ${EffectArray.join(note.changedPaths, ', ')}`,
      );
    }
  }
  if (report.evidenceReason !== undefined) lines.push(`Evidence: ${report.evidenceReason}.`);
  lines.push(`Exit ${report.exitCode}.`);
  return EffectArray.join(lines, '\n');
}

function unavailableReport(
  project: string,
  reason: 'invalid' | 'affected-memory-evidence-unavailable' | 'changed-path-evidence-unavailable',
): {readonly affectedNotes: readonly AffectedNote[]; readonly report: ContextCheckReportV2} {
  const healthReport = buildContextHealthReport({now: new Date(0), project, records: []});
  const report = buildContextCheckReport({
    healthReport,
    selection: {reason: reason === 'invalid' ? 'changed-path-evidence-unavailable' : reason, status: 'unavailable'},
  });
  return {
    affectedNotes: [],
    report: reason === 'invalid' ? {...report, evidenceReason: undefined, evidenceStatus: 'invalid'} : report,
  };
}
