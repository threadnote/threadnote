import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Layer, Path} from 'effect';
import {describe, expect} from 'vitest';
import {contextHealthCaseIdV2} from '@threadnote/context/health_maintenance';
import * as maintenance from '../../src/memory/context/maintenance.js';
import type {ContextMaintenanceCaseV2, MaintenanceState} from '../../src/memory/context/maintenance_contracts.js';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const TEST_LAYER = TestSystemInfoLayer.pipe(Layer.provideMerge(BunServices.layer));
const NOW = '2026-11-01T20:00:00.000Z';

function storedCase(slot: string, reason: string, causeKey?: string): ContextMaintenanceCaseV2 {
  const identity = {project: 'fixture', memoryId: 'tn_fixture', family: 'citation', slot};
  return {
    ...identity,
    caseId: contextHealthCaseIdV2(identity),
    evidenceRevision: 'revision',
    disposition: 'waiting-evidence',
    reason,
    ...(causeKey === undefined ? {} : {causeKey}),
    firstSeen: NOW,
    lastSeen: NOW,
    lastChecked: NOW,
    attemptCount: 1,
    events: [{at: NOW, reason}],
  };
}

// Cases that a graph-on runtime stored before the user turned the graph off.
const STORED = [
  storedCase('anchor:a', 'graph-stale', 'repo:graph-stale'),
  storedCase('anchor:b', 'graph-incomplete', 'repo:graph-incomplete'),
  storedCase('coverage', 'graph-stale, repository-unavailable, not-checked'),
  storedCase('anchor:c', 'repository-unavailable', 'repo:repository-unavailable'),
];

const readStoredCases = (codeGraph: 'off' | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({prefix: 'maintenance-graph-off-'});
    const config = {
      account: 'local',
      agentContextHome: home,
      agentId: 'test',
      manifestPath: path.join(home, 'manifest.yaml'),
      user: 'tester',
      ...(codeGraph === undefined ? {} : {codeGraph}),
    };
    const statePath = yield* maintenance.contextMaintenanceStatePath(config);
    yield* fs.makeDirectory(path.dirname(statePath), {recursive: true});
    const state: MaintenanceState = {
      version: 2,
      paused: false,
      state: 'waiting-evidence',
      generation: 'fixture',
      projects: [],
      cases: STORED,
      receipts: [],
      checkpoints: {},
    };
    yield* maintenance.writeState(config, state);
    return (yield* maintenance.readState(config)).cases;
  });

describe('context maintenance with the code graph off', () => {
  effectIt.effect('shows stored graph-only citation reasons as not-checked', () =>
    Effect.gen(function* () {
      const cases = yield* readStoredCases('off');
      expect(JSON.stringify(cases)).not.toMatch(/graph/u);
      expect(EffectArray.map(cases, item => [item.reason, item.causeKey])).toEqual([
        ['not-checked', 'repo:not-checked'],
        ['not-checked', 'repo:not-checked'],
        ['not-checked, repository-unavailable', undefined],
        ['repository-unavailable', 'repo:repository-unavailable'],
      ]);
      expect(EffectArray.map(cases, item => item.caseId)).toEqual(EffectArray.map(STORED, item => item.caseId));
    }).pipe(provideTestLayer(TEST_LAYER)),
  );

  effectIt.effect('keeps stored reasons while the code graph is on', () =>
    Effect.gen(function* () {
      expect(yield* readStoredCases(undefined)).toEqual(STORED);
    }).pipe(provideTestLayer(TEST_LAYER)),
  );
});
