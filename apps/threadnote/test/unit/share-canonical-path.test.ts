import {String as EffectString} from 'effect';
import * as FC from 'fast-check';
import {describe, expect, it} from 'vitest';
import {parseGitCanonicalSharePath} from '@threadnote/threadnote/share/canonical_path';
import {normalizeGitRemoteUrl} from '@threadnote/threadnote/share/git_remote_url';

const portableSegment = FC.stringMatching(/^[a-z][a-z0-9-]{0,15}$/u).map(value => `project-${value}`);

describe('parseGitCanonicalSharePath', () => {
  it('reads the kind, project and topic of durable and handoff files', () => {
    FC.assert(
      FC.property(portableSegment, portableSegment, (project, topic) => {
        expect(parseGitCanonicalSharePath(`durable/projects/${project}/${topic}.md`)).toEqual({
          kind: 'durable',
          project,
          topic,
        });
        expect(parseGitCanonicalSharePath(`handoffs/active/${project}/${topic}.md`)).toEqual({
          kind: 'handoff',
          project,
          topic,
        });
      }),
    );
  });

  it('rejects malformed share paths', () => {
    FC.assert(
      FC.property(FC.string({maxLength: 64}), value => {
        expect(parseGitCanonicalSharePath(value) === undefined || EffectString.split('/')(value).length === 4).toBe(
          true,
        );
      }),
    );
    for (const path of [
      '',
      'durable/projects/x',
      'durable/projects/x/y.txt',
      '../durable/projects/x/y.md',
      'handoffs/projects/x/y.md',
      'durable/projects/../y.md',
    ])
      expect(parseGitCanonicalSharePath(path), path).toBeUndefined();
  });
});

describe('normalizeGitRemoteUrl', () => {
  it('gives one form to the ssh, https and file addresses of the same remote', () => {
    expect(normalizeGitRemoteUrl('file:///tmp/share.git')).toBe('/tmp/share');
    expect(normalizeGitRemoteUrl('/tmp/share.git')).toBe('/tmp/share');
    expect(normalizeGitRemoteUrl(' ')).toBe('');
    FC.assert(
      FC.property(portableSegment, portableSegment, (owner, repo) => {
        for (const address of [
          `https://github.com/${owner}/${repo}.git`,
          `https://github.com/${owner}/${repo}/`,
          `git@github.com:${owner}/${repo}.git`,
          `ssh://git@github.com/${owner}/${repo}`,
        ])
          expect(normalizeGitRemoteUrl(address)).toBe(`github.com/${owner}/${repo}`);
      }),
    );
  });
});
