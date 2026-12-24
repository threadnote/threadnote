import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect} from 'effect';
import {describe, expect, it} from 'vitest';
import {
  teamMemoryCallerOf,
  teamMemoryCanReadUri,
  teamMemoryHandoffRight,
  teamMemoryDurableWrite,
  teamMemoryScope,
  teamMemoryShareRight,
} from '@threadnote/threadnote/team_memory_server/access';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  type TeamMemoryCallerIdentity,
  type TeamMemoryPerson,
  type TeamMemoryTokenWrites,
  teamMemoryPersonIdentity,
  teamMemoryRequestIdentity,
  teamMemorySourceAgentClient,
} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeTeamMemoryRecallGate,
  teamMemoryToolHandlerWrapper,
} from '@threadnote/threadnote/team_memory_server/recall_gate';
import {CurrentTeamMemoryRequestLogEntry} from '@threadnote/threadnote/team_memory_server/request_log';
import {visibleTeamMemoryWriteStatus} from '@threadnote/threadnote/team_memory_server/write_pipeline';

const USER = 'access-user';
const CONFIG = {
  limits: DEFAULT_TEAM_MEMORY_LIMITS,
  shares: [{id: 'constructor'}, {id: 'docs', remoteWrites: true}, {id: 'mobile'}, {id: 'ops', remoteWrites: true}],
};
const person = (shares: TeamMemoryPerson['shares'], handoffs: TeamMemoryPerson['handoffs'] = 'none') =>
  teamMemoryPersonIdentity(CONFIG, {'x-forwarded-user-agent': 'cursor/1.0'}, {handoffs, label: 'bob', shares});
const group = (writes: TeamMemoryTokenWrites) => teamMemoryRequestIdentity(CONFIG, {}, {label: 'portal', writes});
const shareUri = (share: string) => `threadnote://user/${USER}/memories/shared/${share}/durable/projects/demo/note.md`;
const HANDOFF = `threadnote://user/${USER}/memories/handoffs/active/demo/note.md`;
const teams = (identity: unknown) =>
  EffectArray.map(teamMemoryScope(CONFIG, USER, identity).shares, share => share.team);

describe('team memory access rules', () => {
  it('the scope has only the shares of the caller, and none without an identity', () => {
    expect(teams(group(false))).toEqual(['constructor', 'docs', 'mobile', 'ops']);
    expect(teams(person({docs: 'read', mobile: 'propose', ops: 'write'}))).toEqual(['docs', 'mobile', 'ops']);
    expect(teams(person({}))).toEqual([]);
  });

  it('a value that is no group token and no person has no access', () => {
    const forged = {...group(true), principal: 'admin'};
    for (const identity of [undefined, null, 'gateway', {}, {allowedShares: ['docs']}, forged]) {
      expect(teams(identity)).toEqual([]);
      expect(teamMemoryShareRight(identity, 'docs')).toBeUndefined();
      expect(teamMemoryDurableWrite(identity, 'docs')).toBeUndefined();
      expect(teamMemoryHandoffRight(identity)).toBe('none');
      expect(teamMemoryCanReadUri(identity, USER, shareUri('docs'))).toBe(false);
    }
  });

  it('a person has the configured right for a share, and a group token has write or read for each share', () => {
    const rights = (identity: unknown) =>
      EffectArray.map(['constructor', 'docs', 'mobile', 'ops', 'unknown'], share =>
        teamMemoryShareRight(identity, share),
      );
    expect(rights(person({docs: 'read', mobile: 'propose', ops: 'write'}))).toEqual([
      undefined,
      'read',
      'propose',
      'write',
      undefined,
    ]);
    expect(rights(group(true))).toEqual(['write', 'write', 'write', 'write', undefined]);
    expect(rights(group(false))).toEqual(['read', 'read', 'read', 'read', undefined]);
  });

  it('each right writes, proposes or does neither, as the policy of the share allows', () => {
    const policies = {
      both: {remoteProposals: true, remoteWrites: true},
      closed: {},
      proposals: {remoteProposals: true},
      writes: {remoteWrites: true},
    };
    const ids = ['both', 'writes', 'proposals', 'closed'] as const;
    const config = {limits: DEFAULT_TEAM_MEMORY_LIMITS, shares: EffectArray.map(ids, id => ({id, ...policies[id]}))};
    const modes = (identity: unknown) => EffectArray.map(ids, share => teamMemoryDurableWrite(identity, share));
    const expected = {
      propose: ['propose', undefined, 'propose', undefined],
      read: [undefined, undefined, undefined, undefined],
      write: ['write', 'write', 'propose', undefined],
    };
    for (const right of ['propose', 'read', 'write'] as const) {
      const shares = {both: right, closed: right, proposals: right, writes: right};
      expect(modes(teamMemoryPersonIdentity(config, {}, {handoffs: 'none', label: 'bob', shares})), right).toEqual(
        expected[right],
      );
      const writes = right === 'propose' ? right : right === 'write';
      expect(modes(teamMemoryRequestIdentity(config, {}, {label: 'portal', writes})), right).toEqual(expected[right]);
    }
    // A hidden share is as unknown for a proposal as for a write.
    expect(modes(teamMemoryPersonIdentity(config, {}, {handoffs: 'none', label: 'bob', shares: {}}))).toEqual(
      expected.read,
    );
  });

  it('the handoff right is separate from the shares', () => {
    expect(teamMemoryHandoffRight(person({docs: 'write'}))).toBe('none');
    expect(teamMemoryHandoffRight(person({}, 'read'))).toBe('read');
    expect(teamMemoryHandoffRight(group(true))).toBe('write');
    expect(teamMemoryHandoffRight(group('propose'))).toBe('read');
    expect(teamMemoryHandoffRight(group(false))).toBe('read');
  });

  it('an address is readable only in a readable share, or in the handoffs with the handoff right', () => {
    const reader = person({docs: 'read'});
    expect(teamMemoryCanReadUri(reader, USER, shareUri('docs'))).toBe(true);
    expect(teamMemoryCanReadUri(reader, USER, shareUri('mobile'))).toBe(false);
    expect(teamMemoryCanReadUri(reader, USER, HANDOFF)).toBe(false);
    expect(teamMemoryCanReadUri(person({}, 'read'), USER, HANDOFF)).toBe(true);
    expect(teamMemoryCanReadUri(group(false), USER, shareUri('mobile'))).toBe(true);
  });

  it('a person gets the write status only of a readable share, a readable handoff and a settled operation', () => {
    const status = (structuredContent: Readonly<Record<string, unknown>>) => ({content: [], structuredContent});
    const visible = (identity: unknown, structuredContent: Readonly<Record<string, unknown>>) =>
      visibleTeamMemoryWriteStatus(identity, 'op-1', status(structuredContent))?.structuredContent;
    const unknown = {failureCode: 'unknown-operation', operationId: 'op-1'};
    const reader = person({docs: 'read'});
    const docs = {share: 'docs', state: 'pushed'};
    expect(visible(reader, docs)).toEqual(docs);
    expect(visible(reader, {share: 'mobile', state: 'pushed'})).toEqual(unknown);
    expect(visible(reader, {state: 'settled'})).toEqual({state: 'settled'});
    expect(visible(reader, {state: 'lost'})).toEqual(unknown);
    expect(visible(reader, {state: 'stored', uri: HANDOFF})).toEqual(unknown);
    expect(visible(person({}, 'read'), {state: 'stored', uri: HANDOFF})).toEqual({state: 'stored', uri: HANDOFF});
    // An ID that is no server operation never reaches the owned handoff saves for a person.
    expect(visibleTeamMemoryWriteStatus(reader, 'op-1', undefined)?.structuredContent).toEqual(unknown);
    expect(visibleTeamMemoryWriteStatus(group(false), 'op-1', undefined)).toBeUndefined();
  });

  it('the author of a person has the label, and a group token cannot make such an author', () => {
    expect(teamMemoryCallerOf(person({}))?.principal).toBe('person');
    expect(teamMemorySourceAgentClient(person({}), 'ignored')).toBe('person:bob;unverified:cursor/1.0');
    const forged = teamMemoryRequestIdentity(
      CONFIG,
      {'x-forwarded-user-agent': 'person:bob;unverified:cursor/1.0'},
      {label: 'portal', writes: true},
    );
    expect(teamMemorySourceAgentClient(forged, undefined)).toMatch(/^unverified:/u);
  });

  effectIt.effect('a recall names a stuck share only to a caller that can read it', () =>
    Effect.gen(function* () {
      const wrapper = teamMemoryToolHandlerWrapper({
        deadlineSeconds: 50,
        metrics: makeTeamMemoryMetrics(),
        recallGate: yield* makeTeamMemoryRecallGate({concurrency: 1, queue: 1}),
        stuckShares: () => Effect.succeed(['docs', 'mobile']),
      });
      const recall = (identity: TeamMemoryCallerIdentity | undefined) =>
        wrapper(
          'recall_context',
          Effect.succeed({content: [{text: `See ${shareUri('docs')} and ${shareUri('mobile')}`, type: 'text'}]}),
        ).pipe(
          Effect.provideService(CurrentTeamMemoryRequestLogEntry, {identity, requestId: 'request-1'}),
          Effect.map(result => result.structuredContent),
        );
      const notice = (share: string) => ({share, shareHealth: 'stuck'});
      expect(yield* recall(person({docs: 'read'}))).toEqual({shareNotices: [notice('docs')]});
      expect(yield* recall(person({ops: 'read'}))).toBeUndefined();
      expect(yield* recall(undefined)).toBeUndefined();
      expect(yield* recall(group(false))).toEqual({shareNotices: [notice('docs'), notice('mobile')]});
    }),
  );
});
