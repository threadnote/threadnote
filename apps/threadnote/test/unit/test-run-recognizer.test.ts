import {describe, expect, it} from 'vitest';
import {recognizeTestRun, type RecognizedTestRun} from '../../src/test_runs/recognizer.js';

const ROOT = '/repo';
const recognize = (command: string, cwd = ROOT) => recognizeTestRun(command, cwd, ROOT);
const run = (
  runner: RecognizedTestRun['runner'],
  targets: readonly string[] = [],
  wholeSuite = targets.length === 0,
) => ({
  runner,
  targets,
  wholeSuite,
});

describe('test-run recognizer', () => {
  it.each([
    ['bunx vitest run test/a.test.ts', run('vitest', ['test/a.test.ts'])],
    ['vitest run', run('vitest')],
    ['npx --yes vitest run --reporter dot test/a.test.ts test/a.test.ts', run('vitest', ['test/a.test.ts'])],
    ['./node_modules/.bin/vitest run test/b.test.ts', run('vitest', ['test/b.test.ts'])],
    ['pnpm exec vitest run -t "parses input"', run('vitest', [], false)],
    ['jest src/x.test.js', run('jest', ['src/x.test.js'])],
    ['yarn jest --selectProjects web', run('jest', [], false)],
    ['bun test test/c.test.ts', run('bun-test', ['test/c.test.ts'])],
    ['pytest tests/test_a.py::test_one -q', run('pytest', ['tests/test_a.py::test_one'])],
    ['python3 -m pytest -k slow', run('pytest', [], false)],
    ['uv run pytest', run('pytest')],
    ['go test ./...', run('go-test')],
    ['go test ./pkg/... -run TestX', run('go-test', ['pkg/...'])],
    ['go test -count=1 github.com/acme/tool/...', run('go-test', ['github.com/acme/tool/...'])],
    ['cargo test', run('cargo-test')],
    ['cargo test parser -- --nocapture', run('cargo-test', [], false)],
    ['bazel test //packages/graph:test', run('bazel-test', ['//packages/graph:test'])],
    ['bazel test //...', run('bazel-test')],
    ['bun run bazel -- test //packages/graph:test --test_output=errors', run('bazel-test', ['//packages/graph:test'])],
    ['bun run bazel test :unit', run('bazel-test', ['//:unit'])],
    ['npm test', run('npm-test-script')],
    ['npm run test', run('npm-test-script')],
    ['pnpm test', run('pnpm-test-script')],
    ['yarn run test', run('yarn-test-script')],
    ['bun run test', run('bun-test-script')],
    ['npm test -- --watch=false', run('npm-test-script', [], false)],
    ['time env -u HOME NODE_ENV=test timeout 60 bunx vitest run test/a.test.ts', run('vitest', ['test/a.test.ts'])],
    ['bunx vitest run test/a.test.ts 2>&1 > /dev/null', run('vitest', ['test/a.test.ts'])],
  ])('recognizes %s', (command, expected) => {
    expect(recognize(command)).toEqual(expected);
  });

  it('discards a leading environment assignment with a token-like value', () => {
    const result = recognize('API_TOKEN=secret123 GITHUB_TOKEN="ghp_abc" bunx vitest run test/a.test.ts');
    expect(result).toEqual(run('vitest', ['test/a.test.ts']));
    expect(JSON.stringify(result)).not.toMatch(/secret123|ghp_abc|TOKEN/);
  });

  it('normalizes targets to repo-relative POSIX paths and drops paths outside the worktree', () => {
    expect(recognize('vitest run test/a.test.ts', '/repo/apps/threadnote')).toEqual(
      run('vitest', ['apps/threadnote/test/a.test.ts']),
    );
    expect(recognize('cd apps/threadnote && bunx vitest run ./test/../test/a.test.ts')).toEqual(
      run('vitest', ['apps/threadnote/test/a.test.ts']),
    );
    expect(recognize('vitest run /repo/test/a.test.ts /elsewhere/b.test.ts')).toEqual(
      run('vitest', ['test/a.test.ts']),
    );
    expect(recognize('vitest run /elsewhere/b.test.ts ../outside.test.ts')).toBeUndefined();
    expect(recognize('bazel test :unit', '/repo/packages/graph')).toEqual(run('bazel-test', ['//packages/graph:unit']));
  });

  it.each([
    'ls -la',
    'git status',
    'bun run build',
    'bun run test:unit',
    'vitest watch',
    'echo vitest run',
    'bunx vitest run | tail -20',
    'bunx vitest run || true',
    'bunx vitest run; echo done',
    'bunx vitest run && bunx vitest run test/b.test.ts',
    'bunx vitest run &',
    '(bunx vitest run)',
    'bunx vitest run $(git diff --name-only)',
    'bunx vitest run $FILES',
    'cd ~/repo && bunx vitest run',
    'go build ./...',
    'cargo build',
    'bazel build //...',
    'bunx vitest run "unterminated',
  ])('does not recognize %s', command => {
    expect(recognize(command)).toBeUndefined();
  });
});
