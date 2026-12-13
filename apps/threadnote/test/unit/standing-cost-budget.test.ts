import {BunServices} from '@effect/platform-bun';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, Option as EffectOption} from 'effect';
import * as EffectString from 'effect/String';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {describe, expect, it} from 'vitest';
import {CLAUDE_CODE_ALWAYS_LOAD_META_KEY} from '@threadnote/threadnote/effect/ai/mcp';
import {
  STANDING_COST_BUDGETS,
  gatherStandingCostPieces,
  measureStandingCost,
  toolsetSchemaBytes,
  type StandingCostHostPieces,
  type StandingCostProfile,
} from '@threadnote/threadnote/agent_integration/standing_cost';

const failedPieces = (hosts: readonly StandingCostHostPieces[]) =>
  EffectArray.map(
    EffectArray.filter(measureStandingCost(hosts), entry => !entry.ok),
    entry => entry.piece,
  );

describe('standing cost budget', () => {
  effectIt.effect('keeps every real standing piece within budget and the default toolset within its trim target', () =>
    Effect.gen(function* () {
      const hosts = yield* gatherStandingCostPieces(process.cwd());
      const lines = measureStandingCost(hosts);

      expect(EffectArray.filter(lines, entry => !entry.ok)).toEqual([]);
      for (const host of ['claude', 'codex', 'cursor']) {
        expect(EffectArray.some(lines, entry => entry.piece === `${host}/instruction-block`)).toBe(true);
      }
      const codex = EffectOption.getOrUndefined(EffectArray.findFirst(hosts, host => host.host === 'codex'));
      expect(toolsetSchemaBytes(codex?.tools ?? [])).toBeLessThanOrEqual(
        STANDING_COST_BUDGETS.toolsetSchemaTargetBytes,
      );
    }).pipe(provideTestLayer(BunServices.layer)),
  );

  it('fails and names each oversized piece', () => {
    const profile: StandingCostProfile = {
      instructionBlock: EffectString.repeat(STANDING_COST_BUDGETS.instructionBlockCharacters + 1)('x'),
      profile: 'default',
      serverInstructions: 'Call Threadnote first.',
      skills: [{description: 'Load context.', name: 'threadnote-context'}],
    };
    const upfront = {
      description: 'Always loaded.',
      inputSchema: {type: 'object'},
      meta: {[CLAUDE_CODE_ALWAYS_LOAD_META_KEY]: true},
      name: 'context_brief',
    };
    const oversized = {
      description: EffectString.repeat(STANDING_COST_BUDGETS.toolsetSchemaBytes)('d'),
      inputSchema: {type: 'object'},
      meta: undefined,
      name: 'oversized',
    };

    const failures = failedPieces([
      {host: 'claude', profiles: [{...profile, instructionBlock: 'Call Threadnote first.'}], tools: [upfront]},
      {host: 'codex', profiles: [profile], tools: []},
      {host: 'cursor', profiles: [{...profile, instructionBlock: 'Call Threadnote first.'}], tools: [oversized]},
    ]);

    expect(failures).toEqual(['claude/upfront-tools', 'codex/instruction-block', 'cursor/toolset-schema']);
    expect(
      failedPieces([
        {
          host: 'codex',
          profiles: [
            {...profile, instructionBlock: 'Call Threadnote first.'},
            {...profile, profile: 'codex-cloud-personal'},
          ],
          tools: [],
        },
      ]),
    ).toEqual(['codex/instruction-block[codex-cloud-personal]']);
    expect(
      failedPieces([
        {
          host: 'claude',
          profiles: [{...profile, instructionBlock: 'Call Threadnote first.'}],
          sessionStart: EffectString.repeat(STANDING_COST_BUDGETS.sessionStartBytes + 1)('q'),
          tools: [],
        },
      ]),
    ).toEqual(['claude/session-start']);
  });
});
