import {defineConfig} from 'vitest/config';
import {removeGitRepositoryEnvironment} from '@threadnote/testing/git-environment';

// Keep test git commands out of a repository that an inherited GIT_DIR names; see git-environment.ts.
removeGitRepositoryEnvironment();

export default defineConfig({
  test: {
    env: {THREADNOTE_CODE_GRAPH: 'on'},
    environment: 'node',
    fileParallelism: false,
    hookTimeout: 600_000,
    include: ['apps/threadnote/test/e2e/**/*.windows.e2e.ts'],
    testTimeout: 600_000,
  },
});
