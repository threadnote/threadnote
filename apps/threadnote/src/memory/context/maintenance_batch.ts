import {Array as EffectArray} from 'effect';
import {pipe as EffectArrayPipe} from 'effect';

import {currentMemoryCodeCitations} from '@threadnote/memory/reviewed-support';
import {Clock, DateTime, Effect, FileSystem, Option, Path, Result} from 'effect';
import {canonicalMemoryDocumentContent, type MemoryRecord} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {readCanonicalMutationGeneration} from '@threadnote/store/resource/mutation_generation';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {uriSegment} from '@threadnote/workspace/manifest';
import {validateContextHealthMemoryCitations} from '@threadnote/context/citation_validation';
import type {ContextBriefMemoryCitationValidationV2} from '@threadnote/context/types';
import {readMemoryRecordsByUri} from '../../mcp/server/memory.js';
import {
  advanceContextMaintenanceEvidenceRequest,
  clearContextMaintenanceEvidenceRequest,
  collectContextMaintenanceCitationEvidence,
  deferContextMaintenanceEvidenceRequest,
  readContextMaintenanceCitationAssociation,
  readContextMaintenanceSourceEpoch,
  requestedRootProjectionComplete,
  type ContextMaintenanceEvidenceRequest,
  type ContextMaintenanceWorkerObservation,
} from './maintenance_evidence.js';
import type {ContextMaintenanceCaseV2} from './maintenance.js';
import {maintenanceCitationAdmissionCurrent, recordSourceRevision} from './maintenance_source.js';
import {readContextMaintenanceCanonicalRecord} from './maintenance_inventory.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

/** Inventory records omit bodies; reviewed authority is selected only after its exact canonical reread. */
export const readMaintenanceInventorySubjects = Effect.fn('contextMaintenance.inventorySubjects')(function* (
  config: RuntimeConfig,
  records: readonly MemoryRecord[],
  hashes: ReadonlyMap<string, string>,
) {
  return yield* Effect.forEach(
    records,
    record =>
      record.metadata.reviewedSupport || record.metadata.reviewedSupportError
        ? readContextMaintenanceCanonicalRecord(config, record.uri).pipe(
            Effect.map(current => (current.hash === hashes.get(record.uri) ? current.record : undefined)),
          )
        : Effect.succeed(record),
    {concurrency: 4},
  );
});

export interface MaintenanceWorkerTask {
  readonly record: MemoryRecord;
  readonly project: string;
  readonly chunk: number;
  readonly key: string;
  readonly citationIds?: readonly string[];
}
export interface MaintenanceWorkerEvidence {
  readonly project: string;
  readonly cwd: string;
  readonly records: readonly MemoryRecord[];
  readonly validations: readonly ContextBriefMemoryCitationValidationV2[];
  readonly observation?: ContextMaintenanceWorkerObservation;
}

export const MAINTENANCE_WORKER_BATCH_ANCHOR_LIMIT = 16;
export const MAINTENANCE_WORKER_BATCH_SELECTOR_LIMIT = 8;

export function planMaintenanceWorkerBatches<T extends MaintenanceWorkerTask>(tasks: readonly T[]) {
  const groups: (T & MaintenanceWorkerTask)[][] = [];
  const current = new Map<string, (T & MaintenanceWorkerTask)[]>();
  const slices = EffectArray.flatMap(tasks, (task, __effectFlatMapIndex) => {
    if (!(__effectFlatMapIndex in tasks)) return [];
    const citations = maintenanceTaskCitations(task, task.record);
    const parts: (typeof citations)[number][][] = [];
    for (const citation of citations) {
      const part = parts.at(-1);
      if (
        part === undefined ||
        part.length >= MAINTENANCE_WORKER_BATCH_ANCHOR_LIMIT ||
        new Set(EffectArray.map([...part, citation], item => `${item.repositoryId}:${item.sourceCommit}`)).size >
          MAINTENANCE_WORKER_BATCH_SELECTOR_LIMIT
      )
        parts.push([citation]);
      else part.push(citation);
    }
    return EffectArray.map(parts, part =>
      parts.length === 1 ? task : {...task, citationIds: EffectArray.map(part, citation => citation.id)},
    );
  });
  for (const task of slices) {
    const citations = maintenanceTaskCitations(task, task.record);
    if (citations.length === 0) continue;
    const previous = current.get(task.project);
    const together = previous === undefined ? [] : [...previous, task];
    const anchors = EffectArray.flatMap(together, item => maintenanceTaskCitations(item, item.record));
    if (
      previous === undefined ||
      anchors.length > MAINTENANCE_WORKER_BATCH_ANCHOR_LIMIT ||
      new Set(EffectArray.map(anchors, citation => `${citation.repositoryId}:${citation.sourceCommit}`)).size >
        MAINTENANCE_WORKER_BATCH_SELECTOR_LIMIT
    ) {
      const group = [task];
      groups.push(group);
      current.set(task.project, group);
    } else previous.push(task);
  }
  return groups;
}

function maintenanceTaskCitations(task: MaintenanceWorkerTask, record: MemoryRecord) {
  const citations = currentMemoryCodeCitations(record).slice(task.chunk * 64, (task.chunk + 1) * 64);
  return task.citationIds === undefined
    ? citations
    : EffectArray.filter(
        citations,
        (citation, __effectArrayIndex2) => __effectArrayIndex2 in citations && task.citationIds!.includes(citation.id),
      );
}

export function mergeMaintenanceWorkerEvidence(
  left: MaintenanceWorkerEvidence,
  right: MaintenanceWorkerEvidence,
): MaintenanceWorkerEvidence {
  const records = EffectArray.map(
    [...new Set(EffectArray.map([...left.records, ...right.records], record => record.uri))],
    uri => {
      const first = Option.getOrUndefined(EffectArray.findFirst(left.records, record => record.uri === uri));
      const second = Option.getOrUndefined(EffectArray.findFirst(right.records, record => record.uri === uri));
      const record = second ?? first!;
      return {
        ...record,
        metadata: {
          ...record.metadata,
          codeCitations: [
            ...new Map(
              EffectArray.map(
                [...(first?.metadata.codeCitations ?? []), ...(second?.metadata.codeCitations ?? [])],
                citation => [citation.id, citation],
              ),
            ).values(),
          ],
        },
      };
    },
  );
  const before = left.observation,
    after = right.observation;
  const compatible =
    before !== undefined &&
    after !== undefined &&
    before.sourceEpoch === after.sourceEpoch &&
    before.memoryGeneration !== undefined &&
    after.memoryGeneration !== undefined &&
    EffectArray.every(
      EffectRecord.toEntries(before.association.bySelector),
      ([selector, epoch]) =>
        after.association.bySelector[selector] === undefined || after.association.bySelector[selector] === epoch,
    ) &&
    EffectArray.every(
      EffectRecord.toEntries(before.association.sourceEpochs),
      ([root, epoch]) =>
        after.association.sourceEpochs[root] === undefined || after.association.sourceEpochs[root] === epoch,
    ) &&
    EffectArray.every(left.records, record =>
      EffectArray.every(right.records, next => next.uri !== record.uri || next.content === record.content),
    );
  const bySelector = EffectRecord.fromEntries(
    EffectRecord.toEntries({...before?.association.bySelector, ...after?.association.bySelector}).sort(([a], [b]) =>
      Effect2.pipe(a, EffectString.localeCompare(b)),
    ),
  );
  const observation = !compatible
    ? undefined
    : {
        ...after,
        association: {
          epoch: sha256HexSync(JSON.stringify([EffectRecord.keys(bySelector).length, bySelector])),
          bySelector,
          roots: [...new Set([...before.association.roots, ...after.association.roots])],
          sourceEpochs: {...before.association.sourceEpochs, ...after.association.sourceEpochs},
        },
      };
  const validations = EffectArray.map(
    [...new Set(EffectArray.map([...left.validations, ...right.validations], validation => validation.uri))],
    uri => ({
      uri,
      receipts: [
        ...new Map(
          EffectArray.map(
            EffectArray.flatMap(
              EffectArray.filter<ContextBriefMemoryCitationValidationV2>(
                [...left.validations, ...right.validations],
                validation => validation.uri === uri,
              ),
              validation => validation.receipts,
            ),
            receipt => [receipt.citationId, receipt],
          ),
        ).values(),
      ],
    }),
  );
  return {...right, records, observation, validations};
}

export const readMaintenanceWorkerSubjectGeneration = Effect.fn('contextMaintenance.workerSubjectFence')(function* (
  config: RuntimeConfig,
  records: readonly MemoryRecord[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const before = yield* readCanonicalMutationGeneration(fs, path, config.agentContextHome, config.account);
  const current = yield* readMemoryRecordsByUri(
    config,
    EffectArray.map(records, record => record.uri),
  );
  const after = yield* readCanonicalMutationGeneration(fs, path, config.agentContextHome, config.account);
  return before === after &&
    EffectArray.every(records, record =>
      EffectArray.some(
        current,
        next => next.uri === record.uri && next.metadata.status === 'active' && next.content === record.content,
      ),
    )
    ? after
    : undefined;
});

export const collectMaintenanceWorkerBatch = Effect.fn('contextMaintenance.workerBatch')(function* <R = never>(
  config: RuntimeConfig,
  tasks: readonly MaintenanceWorkerTask[],
  cwd: string,
  skip?: (record: MemoryRecord, observation: ContextMaintenanceWorkerObservation) => Effect.Effect<boolean, unknown, R>,
) {
  const project = tasks[0].project;
  const current = yield* readMemoryRecordsByUri(config, [...new Set(EffectArray.map(tasks, task => task.record.uri))]);
  const records = EffectArray.map(current, record => ({
    ...record,
    metadata: {
      ...record.metadata,
      codeCitations: EffectArray.flatMap(
        EffectArray.filter<MaintenanceWorkerTask>(tasks, task => task.record.uri === record.uri),
        task => maintenanceTaskCitations(task, record),
      ),
    },
  }));
  const candidates = EffectArray.map(records, record => ({
    codeCitations: record.metadata.codeCitations ?? [],
    uri: record.uri,
  }));
  const citations = EffectArray.flatMap(records, record => record.metadata.codeCitations ?? []);
  if (
    citations.length > MAINTENANCE_WORKER_BATCH_ANCHOR_LIMIT ||
    new Set(EffectArray.map(citations, citation => `${citation.repositoryId}:${citation.sourceCommit}`)).size >
      MAINTENANCE_WORKER_BATCH_SELECTOR_LIMIT
  )
    return {project, cwd, records, validations: [], observation: undefined} satisfies MaintenanceWorkerEvidence;
  if (candidates.length === 0) {
    const association = yield* readContextMaintenanceCitationAssociation(
      config,
      cwd,
      EffectArray.flatMap(records, record => record.metadata.codeCitations ?? []),
    );
    const sourceEpoch = association.sourceEpochs[cwd] ?? (yield* readContextMaintenanceSourceEpoch(config, cwd));
    const memoryGeneration = yield* readCanonicalMutationGeneration(
      yield* FileSystem.FileSystem,
      yield* Path.Path,
      config.agentContextHome,
      config.account,
    ).pipe(Effect.orElseSucceed(() => undefined));
    return {
      project,
      cwd,
      records,
      validations: [],
      observation: {association, sourceEpoch, memoryGeneration},
    } satisfies MaintenanceWorkerEvidence;
  }
  let observation: ContextMaintenanceWorkerObservation | undefined;
  const validations = yield* collectContextMaintenanceCitationEvidence<
    R | Effect.Services<ReturnType<typeof validateContextHealthMemoryCitations>>
  >(config, project, records, candidates, cwd, {
    mode: 'worker',
    skipWorkerValidation: skip,
    workerSubjectFence: () => readMaintenanceWorkerSubjectGeneration(config, records),
    observeWorker: value =>
      Effect.sync(() => {
        observation = value;
      }),
    validate: selected =>
      validateContextHealthMemoryCitations(config, {callerCwd: cwd, kind: 'repository', project}, selected, {
        fullScan: true,
      }),
  }).pipe(Effect.orElseSucceed(() => []));
  return {project, cwd, records, validations, observation} satisfies MaintenanceWorkerEvidence;
});

export const prepareMaintenanceWorkerBatches = Effect.fn('contextMaintenance.prepareWorkerBatches')(function* (
  config: RuntimeConfig,
  tasks: readonly MaintenanceWorkerTask[],
  roots: ReadonlyMap<string, string>,
  cwd: string,
  started: number,
  now: string,
  checkpoints: Readonly<
    Record<
      string,
      {
        readonly memoryHash?: string;
        readonly citationAdmissionVersion?: number;
        readonly sourceEpoch?: string;
        readonly retryAt?: string;
        readonly revision: string;
        readonly sourceRevision?: string;
      }
    >
  >,
  cases: ReadonlyMap<string, ContextMaintenanceCaseV2>,
) {
  const batches: MaintenanceWorkerEvidence[] = [];
  const batchByTask = new Map<string, MaintenanceWorkerEvidence>();
  const groups = planMaintenanceWorkerBatches(tasks);
  const remaining = new Map<string, number>();
  for (const task of groups.flat()) remaining.set(task.key, (remaining.get(task.key) ?? 0) + 1);
  for (const group of groups) {
    if (remaining.get(groups[0][0].key) === 0 && (yield* Clock.currentTimeMillis) - started > 5_000) break;
    const root = roots.get(group[0].project) ?? cwd;
    const batch = yield* collectMaintenanceWorkerBatch(config, group, root, (record, observation) =>
      Effect.gen(function* () {
        const checks = EffectArray.map(
          EffectArray.filter(group, task => task.record.uri === record.uri),
          task => checkpoints[task.key],
        );
        if (EffectArray.some(checks, check => !maintenanceCitationAdmissionCurrent(record, check))) return false;
        if (
          !EffectArray.every(
            checks,
            check =>
              check?.memoryHash === sha256HexSync(canonicalMemoryDocumentContent(record.content)) &&
              check.sourceEpoch === observation.sourceEpoch &&
              (check.retryAt === undefined || check.retryAt > now),
          )
        )
          return false;
        if (
          !EffectArray.some(
            [...cases.values()],
            item =>
              item.project === group[0].project &&
              item.disposition === 'waiting-evidence' &&
              item.memoryId === (record.metadata.memoryId ?? record.uri) &&
              ((item.nextAttemptAt !== undefined && item.nextAttemptAt > now) ||
                EffectArray.some(checks, check => item.wake?.revision === check.revision)),
          )
        )
          return false;
        const revision = yield* recordSourceRevision(config, record, root, observation.association);
        return EffectArray.every(checks, check => check.sourceRevision === revision);
      }),
    );
    batches.push(batch);
    for (const task of group) {
      const previous = batchByTask.get(task.key);
      batchByTask.set(task.key, previous === undefined ? batch : mergeMaintenanceWorkerEvidence(previous, batch));
      remaining.set(task.key, remaining.get(task.key)! - 1);
    }
  }
  for (const [key, count] of remaining) if (count > 0) batchByTask.delete(key);
  return {batches, batchByTask};
});

export function maintenanceWorkerRecordValidations(evidence: MaintenanceWorkerEvidence, record: MemoryRecord) {
  const original = Option.getOrUndefined(
    EffectArray.findFirst(evidence.records, original => original.uri === record.uri),
  );
  if (
    evidence.observation === undefined ||
    original?.content !== record.content ||
    (record.metadata.project ?? 'unscoped') !== evidence.project
  )
    return [];
  const ids = new Set(EffectArray.map(currentMemoryCodeCitations(record), citation => citation.id));
  return EffectArray.map(
    EffectArrayPipe(evidence.validations, __effectFilterValues =>
      EffectArray.filter(
        __effectFilterValues,
        (validation, __effectFilterIndex) =>
          __effectFilterIndex in __effectFilterValues && validation.uri === record.uri,
      ),
    ),
    validation => ({
      ...validation,
      receipts: EffectArrayPipe(validation.receipts, __effectArrayValues =>
        EffectArray.filter(
          __effectArrayValues,
          (receipt, __effectArrayIndex3) => __effectArrayIndex3 in __effectArrayValues && ids.has(receipt.citationId),
        ),
      ),
    }),
  );
}

export function maintenanceWorkerCheckpointReusable(
  record: MemoryRecord,
  check:
    | {
        readonly revision: string;
        readonly checkedCitations?: number;
        readonly citationAdmissionVersion?: number;
        readonly retryAt?: string;
      }
    | undefined,
  evidence: MaintenanceWorkerEvidence | undefined,
  revision: string,
  now: string,
  recheck: boolean,
) {
  if (recheck || !maintenanceCitationAdmissionCurrent(record, check)) return false;
  const observedCitations =
    evidence === undefined
      ? 0
      : EffectArray.filter(
          EffectArrayPipe(maintenanceWorkerRecordValidations(evidence, record), __effectArrayValues2 =>
            EffectArray.flatMap(__effectArrayValues2, (validation, __effectArrayIndex4) =>
              __effectArrayIndex4 in __effectArrayValues2 ? validation.receipts : [],
            ),
          ),
          receipt => receipt.status !== 'unknown' || receipt.provenance === 'historical-verified',
        ).length;
  return (
    check?.revision === revision &&
    observedCitations <= (check.checkedCitations ?? 0) &&
    (check.retryAt === undefined || check.retryAt > now)
  );
}

export const maintenanceWorkerBatchCurrent = Effect.fn('contextMaintenance.workerClosingFence')(function* (
  config: RuntimeConfig,
  evidence: MaintenanceWorkerEvidence,
) {
  const observed = evidence.observation;
  if (observed === undefined || observed.memoryGeneration === undefined) return false;
  const association = yield* readContextMaintenanceCitationAssociation(
    config,
    evidence.cwd,
    EffectArrayPipe(evidence.records, __effectArrayValues2 =>
      EffectArray.flatMap(__effectArrayValues2, (record, __effectArrayIndex4) =>
        __effectArrayIndex4 in __effectArrayValues2 ? (record.metadata.codeCitations ?? []) : [],
      ),
    ),
  );
  const source =
    association.sourceEpochs[evidence.cwd] ?? (yield* readContextMaintenanceSourceEpoch(config, evidence.cwd));
  const generation = yield* readMaintenanceWorkerSubjectGeneration(config, evidence.records).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  return (
    generation !== undefined && source === observed.sourceEpoch && association.epoch === observed.association.epoch
  );
});

export function selectRequestedMaintenanceUris(uris: readonly string[], cursor: string | undefined, limit: number) {
  const ordered = [...new Set(uris)].sort();
  const following =
    cursor === undefined
      ? -1
      : Option.getOrElse(
          EffectArray.findFirstIndex(ordered, uri => uri > cursor),
          () => -1,
        );
  const after = following < 0 ? 0 : following;
  return [...ordered.slice(after), ...ordered.slice(0, after)].slice(0, limit);
}

export function selectRelationBoundedMaintenanceWindow<T extends {readonly record: MemoryRecord}>(
  candidates: readonly T[],
): readonly T[] {
  const relation = Option.getOrElse(
    EffectArray.findFirstIndex(candidates, task => (task.record.metadata.relations?.length ?? 0) > 0),
    () => -1,
  );
  return relation < 0 ? candidates : candidates.slice(0, Math.max(1, relation));
}

export const runRequestedMaintenanceProjection = Effect.fn('contextMaintenance.requestedRoot')(function* (
  config: RuntimeConfig,
  request: ContextMaintenanceEvidenceRequest,
  active: readonly MemoryRecord[],
  inventory: readonly MemoryRecord[],
  inventoryComplete: boolean,
) {
  const byUri = new Map(EffectArray.map(active, record => [record.uri, record]));
  const now = yield* Clock.currentTimeMillis;
  const eligible = EffectArrayPipe(request.uris, __effectArrayValues2 =>
    EffectArray.filter(
      __effectArrayValues2,
      (uri, __effectArrayIndex4) =>
        __effectArrayIndex4 in __effectArrayValues2 && !(Date.parse(request.deferredUntil?.[uri] ?? '') > now),
    ),
  );
  const selected = selectRequestedMaintenanceUris(eligible, request.cursor, 4);
  if (selected.length > 0)
    yield* advanceContextMaintenanceEvidenceRequest(
      config,
      request.project,
      request.cwd,
      selected.at(-1)!,
      request.revision,
      request.page,
    );
  const completed = new Set<string>();
  for (const uri of selected) {
    const record = byUri.get(uri);
    if (record !== undefined && currentMemoryCodeCitations(record).length > 0) continue;
    if (yield* requestedSubjectObsolete(config, uri, inventory, inventoryComplete)) {
      yield* clearContextMaintenanceEvidenceRequest(
        config,
        request.project,
        request.cwd,
        [uri],
        request.revision,
        request.page,
      );
      completed.add(uri);
    }
  }
  const tasks = EffectArray.flatMap(selected, (uri, __effectFlatMapIndex) => {
    if (!(__effectFlatMapIndex in selected)) return [];
    const record = byUri.get(uri);
    return record === undefined ||
      record.metadata.status !== 'active' ||
      record.metadata.project !== request.project ||
      currentMemoryCodeCitations(record).length === 0 ||
      (record.metadata.citationErrors?.length ?? 0) > 0
      ? []
      : [{record, project: request.project, chunk: 0, key: uri}];
  });
  for (const group of planMaintenanceWorkerBatches(tasks)) {
    const evidence = yield* collectMaintenanceWorkerBatch(config, group, request.cwd);
    if (evidence.observation === undefined || !(yield* maintenanceWorkerBatchCurrent(config, evidence))) continue;
    for (const task of group) {
      const current = Option.getOrUndefined(
        EffectArray.findFirst(evidence.records, record => record.uri === task.record.uri),
      );
      if (current === undefined) continue;
      // The inventory has the hash of the exact file, but the content of a parsed record has no outer white space.
      const canonical = yield* readContextMaintenanceCanonicalRecord(config, current.uri).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (canonical?.hash !== task.record.content || canonical.record.content !== current.content) continue;
      const expected = new Set(EffectArray.map(current.metadata.codeCitations ?? [], citation => citation.id));
      const validated = new Set(
        EffectArrayPipe(
          evidence.validations,
          __effectFilterValues =>
            EffectArray.filter(
              __effectFilterValues,
              (validation, __effectFilterIndex) =>
                __effectFilterIndex in __effectFilterValues && validation.uri === current.uri,
            ),
          __effectArrayValues2 =>
            EffectArray.flatMap(__effectArrayValues2, (validation, __effectArrayIndex4) =>
              __effectArrayIndex4 in __effectArrayValues2
                ? EffectArray.map(validation.receipts, receipt => receipt.citationId)
                : [],
            ),
        ),
      );
      if (
        expected.size !== validated.size ||
        EffectArray.some([...expected], id => !validated.has(id)) ||
        !(yield* requestedRootProjectionComplete(config, request.project, request.cwd, current, evidence.observation))
      )
        continue;
      yield* clearContextMaintenanceEvidenceRequest(
        config,
        request.project,
        request.cwd,
        [current.uri],
        request.revision,
        request.page,
      );
      completed.add(current.uri);
    }
  }
  const failed = EffectArray.filter(
    selected,
    (uri, __effectArrayIndex) => __effectArrayIndex in selected && !completed.has(uri),
  );
  if (failed.length > 0)
    yield* deferContextMaintenanceEvidenceRequest(
      config,
      request.project,
      request.cwd,
      failed,
      DateTime.formatIso(DateTime.makeUnsafe(now + 120_000)),
      request.revision,
      request.page,
    );
});

const requestedSubjectObsolete = Effect.fn('contextMaintenance.requestedSubjectObsolete')(function* (
  config: RuntimeConfig,
  uri: string,
  inventory: readonly MemoryRecord[],
  complete: boolean,
) {
  if (!complete) return false;
  const prefix = `threadnote://user/${uriSegment(config.user)}/memories/`;
  if (!Effect2.pipe(uri, EffectString.startsWith(prefix))) return false;
  const relative = Effect2.pipe(uri, EffectString.slice(prefix.length));
  if (
    Effect2.pipe(relative, EffectString.startsWith('/')) ||
    EffectArray.some(
      Effect2.pipe(relative, EffectString.split('/')),
      segment => segment === '..' || segment.length === 0,
    )
  )
    return false;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(
    config.agentContextHome,
    'data',
    config.account,
    'user',
    uriSegment(config.user),
    'memories',
    relative,
  );
  const before = yield* readCanonicalMutationGeneration(fs, path, config.agentContextHome, config.account);
  const first = yield* fs.stat(file).pipe(Effect.result);
  if (Result.isFailure(first)) {
    if (first.failure.reason._tag !== 'NotFound' || EffectArray.some(inventory, record => record.uri === uri))
      return false;
    return before === (yield* readCanonicalMutationGeneration(fs, path, config.agentContextHome, config.account));
  }
  if (first.success.type !== 'File' || Option.isSome(yield* fs.readLink(file).pipe(Effect.option))) return false;
  const current = (yield* readMemoryRecordsByUri(config, [uri]))[0];
  const last = yield* fs.stat(file).pipe(Effect.option);
  const after = yield* readCanonicalMutationGeneration(fs, path, config.agentContextHome, config.account);
  return (
    current !== undefined &&
    (current.metadata.status !== 'active' || currentMemoryCodeCitations(current).length === 0) &&
    (current.metadata.citationErrors?.length ?? 0) === 0 &&
    Option.isSome(last) &&
    first.success.size === last.value.size &&
    JSON.stringify(first.success.mtime) === JSON.stringify(last.value.mtime) &&
    before === after
  );
});

export function invalidateMaintenanceWorkerBatch(
  evidence: MaintenanceWorkerEvidence,
  cases: Map<string, ContextMaintenanceCaseV2>,
  previous: ReadonlyMap<string, ContextMaintenanceCaseV2>,
  checkpoints: Record<string, unknown>,
) {
  const subjects = new Set(EffectArray.map(evidence.records, record => record.metadata.memoryId ?? record.uri));
  for (const [id, item] of cases)
    if (
      item.project === evidence.project &&
      subjects.has(item.memoryId) &&
      (Effect2.pipe(item.family, EffectString.startsWith('citation')) || item.family === 'current-support')
    ) {
      const original = previous.get(id);
      cases.set(
        id,
        original ?? {
          ...item,
          disposition: 'waiting-evidence',
          reason: 'worker-evidence-changed',
          nextAttemptAt: undefined,
          wake: undefined,
        },
      );
    }
  for (const key of EffectRecord.keys(checkpoints))
    if (EffectArray.some([...subjects], subject => Effect2.pipe(key, EffectString.startsWith(`${subject}:`))))
      delete checkpoints[key];
}
