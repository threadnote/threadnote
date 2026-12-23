import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it} from '@effect/vitest';
import * as EffectString from 'effect/String';
import {withoutGitRepositoryEnvironment} from '../../src/git-environment.js';

const git = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) =>
  EffectString.trim(execFileSync('git', args, {cwd, encoding: 'utf8', env}));

it('keeps fixture git commands out of the repository that an inherited GIT_DIR names', () => {
  const root = mkdtempSync(join(tmpdir(), 'threadnote-git-environment-'));
  try {
    const outer = join(root, 'outer');
    const bare = join(root, 'pathless.git');
    mkdirSync(outer);
    mkdirSync(bare);
    const clean = withoutGitRepositoryEnvironment();
    git(['init', '--quiet'], outer, clean);
    // Without a path, `git init --bare` re-initializes the repository that GIT_DIR names as bare.
    git(['init', '--bare', '--quiet'], bare, withoutGitRepositoryEnvironment({...clean, GIT_DIR: join(outer, '.git')}));
    expect(git(['rev-parse', '--is-bare-repository'], bare, clean)).toBe('true');
    expect(git(['config', 'core.bare'], outer, clean)).toBe('false');
  } finally {
    rmSync(root, {force: true, recursive: true});
  }
});
