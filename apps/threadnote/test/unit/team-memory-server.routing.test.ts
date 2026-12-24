import {describe, expect, it} from 'vitest';
import {routeDurableWrite, type DurableWriteRouteInput} from '@threadnote/threadnote/team_memory_server/routing';

const allowed = [
  {projects: ['on-call-runbooks'], accepts: 'write' as const, share: 'on-call'},
  {projects: ['mobile-sync', 'shared-ui'], accepts: 'write' as const, share: 'docs-mobile'},
  {projects: ['shared-ui'], accepts: 'write' as const, share: 'docs-desktop'},
];

const route = (input: Omit<DurableWriteRouteInput, 'allowed'>) => routeDurableWrite({allowed, ...input});

describe('team memory durable write routing', () => {
  it.each([
    {name: 'share argument wins', input: {project: 'mobile-sync', requestedShare: 'on-call'}, share: 'on-call'},
    {
      name: 'share argument for a new project',
      input: {project: 'new-app', requestedShare: 'docs-mobile'},
      share: 'docs-mobile',
    },
    {
      name: 'the one share that holds the project',
      input: {project: 'mobile-sync', requestedShare: undefined},
      share: 'docs-mobile',
    },
    {
      name: 'project names normalize like URI segments',
      input: {project: 'Mobile Sync', requestedShare: undefined},
      share: 'docs-mobile',
    },
    {
      name: 'the share that holds replaceUri',
      input: {project: 'shared-ui', replaceShare: 'docs-desktop', requestedShare: undefined},
      share: 'docs-desktop',
    },
  ])('routes: $name', ({input, share}) => {
    expect(route(input)).toEqual({_tag: 'routed', share});
  });

  it.each([
    {
      name: 'a new project without share',
      input: {project: 'new-app', requestedShare: undefined},
      failureCode: 'share-required',
    },
    {
      name: 'a project in two shares',
      input: {project: 'shared-ui', requestedShare: undefined},
      failureCode: 'project-in-several-shares',
    },
    {
      name: 'a share that is not allowed',
      input: {project: 'mobile-sync', requestedShare: 'finance'},
      failureCode: 'share-not-allowed',
    },
    {
      name: 'no project and no share',
      input: {project: undefined, requestedShare: undefined},
      failureCode: 'share-required',
    },
    {
      name: 'replaceUri outside every share',
      input: {project: 'mobile-sync', replaceShare: null, requestedShare: undefined},
      failureCode: 'share-not-allowed',
    },
    {
      name: 'share that does not hold replaceUri',
      input: {project: 'shared-ui', replaceShare: 'docs-desktop', requestedShare: 'docs-mobile'},
      failureCode: 'share-not-allowed',
    },
  ])('rejects $name with the allowed shares and their projects', ({input, failureCode}) => {
    const routed = route(input);
    expect(routed).toMatchObject({_tag: 'rejected', allowedShares: allowed, failureCode});
    if (routed._tag === 'rejected') expect(routed.message).toContain('docs-mobile (mobile-sync, shared-ui)');
  });

  it('routes a project to the share that holds it when that share has no remote writes', () => {
    const mixed = [
      {projects: ['docs'], accepts: 'none' as const, share: 'docs-desktop'},
      {projects: ['threadnote'], accepts: 'write' as const, share: 'threadnote'},
    ];
    expect(routeDurableWrite({allowed: mixed, project: 'docs', requestedShare: undefined})).toEqual({
      _tag: 'routed',
      share: 'docs-desktop',
    });
    expect(routeDurableWrite({allowed: mixed, project: 'docs', requestedShare: 'docs-desktop'})).toEqual({
      _tag: 'routed',
      share: 'docs-desktop',
    });
  });

  it('lists only shares that accept a write or a proposal when a project is new', () => {
    const mixed = [
      {projects: ['docs'], accepts: 'none' as const, share: 'docs-desktop'},
      {projects: [], accepts: 'propose' as const, share: 'threadnote'},
    ];
    const routed = routeDurableWrite({allowed: mixed, project: 'new-app', requestedShare: undefined});
    expect(routed).toMatchObject({
      _tag: 'rejected',
      allowedShares: [{projects: [], accepts: 'propose', share: 'threadnote'}],
      failureCode: 'share-required',
    });
    if (routed._tag === 'rejected') {
      expect(routed.message).toContain('threadnote');
      expect(routed.message).not.toContain('docs-desktop');
    }
  });

  it('returns share-read-only when no share accepts remote durable writes', () => {
    const readOnly = [
      {projects: ['docs'], accepts: 'none' as const, share: 'docs-desktop'},
      {projects: [], accepts: 'none' as const, share: 'threadnote'},
    ];
    for (const project of [undefined, 'new-app'] as const) {
      const routed = routeDurableWrite({allowed: readOnly, project, requestedShare: undefined});
      expect(routed).toMatchObject({_tag: 'rejected', failureCode: 'share-read-only', retrySafe: false});
      if (routed._tag === 'rejected') {
        expect(routed.message).toContain('No share accepts remote durable writes');
        expect(routed.message).toContain('handoff');
      }
    }
  });
});
