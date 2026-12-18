import {defineConfig} from 'vitest/config';
import {CI_STANDARD_TEST_TIMEOUT_MILLISECONDS} from './tools/ci/vitest-plan.js';

// Keep this config a static literal: `threadnote context prefinish` reads `test.include` without running the file, and
// an environment-dependent selection would hide which tests a run collected. CI long groups live in
// tools/ci/vitest-ci.config.ts.
export default defineConfig({
  assetsInclude: ['**/*.gguf'],
  test: {
    // Test files use isolated Threadnote homes, so the production home-scoped
    // parser-slot locks cannot bound child processes across Vitest workers.
    // Dedicated parser-pool and heavy-tail tests exercise parallel extraction.
    // The graph is off by default in the product. Graph tests need it on; tests of the default unset this variable.
    env: {THREADNOTE_CODE_GRAPH: 'on', THREADNOTE_CODE_GRAPH_PARSER_WORKERS: '1'},
    environment: 'node',
    // Keep worker pressure invariant across local and hosted runs. Four outer
    // CI shards provide parallelism; varying an inner pool with runner capacity
    // only makes contention-sensitive test timing nondeterministic.
    maxWorkers: 2,
    hookTimeout: 30_000,
    // Keep test git commands out of a repository that an inherited GIT_DIR names; see git-environment.ts.
    setupFiles: ['packages/testing/src/vitest-setup.ts'],
    include: [
      'apps/threadnote/test/**/*.test.{ts,tsx}',
      'apps/website/test/**/*.test.ts',
      'infra/*/test/**/*.test.ts',
      'packages/*/test/**/*.test.{ts,tsx}',
      'tools/bazel/test/*.test.ts',
      'tools/ci/test/*.test.ts',
      'tools/diagnostics/test/*.test.ts',
      'tools/workspace/test/*.test.ts',
    ],
    testTimeout: CI_STANDARD_TEST_TIMEOUT_MILLISECONDS,
    coverage: {
      provider: 'istanbul',
      reporter: ['text', 'html', 'lcov'],
      include: ['apps/threadnote/src/**/*.ts', 'packages/*/src/**/*.ts'],
      exclude: [
        '**/test/**',
        'packages/testing/**',
        'apps/threadnote/src/types.ts',
        'apps/threadnote/src/threadnote.ts',
        'apps/threadnote/src/mcp/server/index.ts',
        'apps/threadnote/src/mcp/index.ts',
        'apps/threadnote/src/mcp/install.ts',
        'apps/threadnote/src/hooks.ts',
        'apps/threadnote/src/lifecycle.ts',
        'apps/threadnote/src/seeding.ts',
        'apps/threadnote/src/memory/index.ts',
        'apps/threadnote/src/memory/commands.ts',
        'apps/threadnote/src/runtime.ts',
        'apps/threadnote/src/release/check.ts',
      ],
    },
  },
});
