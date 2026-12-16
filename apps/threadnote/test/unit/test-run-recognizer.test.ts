import {describe, expect, it} from 'vitest';
import {recognizeTestRun, splitLeadingDirectory, type RecognizedTestRun} from '../../src/test_runs/recognizer.js';

const ROOT = '/repo';
/** The recorded fields. `inexact` has its own tests. */
const recognize = (command: string, cwd = ROOT) => {
  const recognized = recognizeTestRun(command, cwd, ROOT);
  if (recognized === undefined) return undefined;
  const {runner, targets, wholeSuite} = recognized;
  return {runner, targets, wholeSuite};
};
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
    [
      'bun --bun vitest run apps/threadnote/test/unit/a.test.ts',
      run('vitest', ['apps/threadnote/test/unit/a.test.ts']),
    ],
    ['bun --bun jest src/x.test.js', run('jest', ['src/x.test.js'])],
    ['jest src/x.test.js', run('jest', ['src/x.test.js'])],
    ['npx jest --bail src/x.test.js', run('jest', ['src/x.test.js'])],
    ['jest -b src/x.test.js', run('jest', ['src/x.test.js'])],
    ['yarn jest --selectProjects web', run('jest', [], false)],
    ['bun test test/c.test.ts', run('bun-test', ['test/c.test.ts'])],
    ['pytest tests/test_a.py::test_one -q', run('pytest', ['tests/test_a.py::test_one'])],
    ['uv run pytest', run('pytest')],
    ['go test ./...', run('go-test')],
    ['go test .', run('go-test', ['.'], false)],
    ['cargo test --workspace', run('cargo-test')],
    ['cargo test --workspace -- --nocapture', run('cargo-test')],
    ['cargo test', run('cargo-test', [], false)],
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
    ['env -i -uHOME nice -n5 npx --package=vitest vitest run', run('vitest')],
    ['A=$HOME B="$HOME/x" vitest run', run('vitest')],
    ['vitest run 2>&1', run('vitest')],
    ['uv run --frozen --with=pytest-cov pytest', run('pytest')],
    ['bunx vitest run test/a.test.ts 2>&1 > /dev/null', run('vitest', ['test/a.test.ts'])],
  ])('recognizes %s', (command, expected) => {
    expect(recognize(command)).toEqual(expected);
  });

  it.each([
    'bunx vitest run test/a.test.ts > /dev/null 2>&1',
    'npx vitest --run --reporter verbose --no-color test/a.test.ts',
    'pnpm exec vitest run --reporter=dot test',
    'npm exec -- vitest run',
    'jest --verbose --silent --colors src/x.test.js',
    'bun test test/c.test.ts',
    'pytest -q -vv -ra --tb=short --no-header tests/test_a.py::test_one',
    'go test -v ./pkg/... ./cmd',
    'go test ./pkg ./cmd -v',
    'cargo test --workspace --quiet --color never',
    'bazel test --test_output=errors --verbose_failures //a:b //c/...',
    'npm test',
  ])('is exact: %s', command => {
    expect(recognizeTestRun(command, ROOT, ROOT)).not.toHaveProperty('inexact');
  });

  it.each([
    ...['CI=1 vitest run', 'export CI=1; vitest run', 'env CI=1 vitest run', 'bunx CI=1 vitest run'],
    ...[
      'vitest run --coverage',
      'vitest run --silent',
      'vitest run --config ci.ts',
      'vitest run --reporter $ARGS a.ts',
    ],
    ...['jest --bail', 'jest --ci', 'bun test --concurrent', 'pytest -x', 'pytest -vs', 'pytest -p no:x'],
    ...[
      'go test -tags integration ./...',
      'go test -short ./...',
      'go test -count=0 ./...',
      'go test -exec true ./...',
    ],
    ...['cargo test', 'cargo test --workspace --all-features', 'cargo test --workspace -- --nocapture'],
    ...['bazel test --test_env=SUITE=smoke //a:t', 'bazel --output_base=/tmp/b test //...', 'bun run bazel test //a:t'],
    ...['npm test -- --coverage', 'npm --silent test'],
    ...['npx --yes vitest run', 'npx --package=vitest@1 vitest run', 'bun --bun vitest run', 'pnpm dlx vitest run'],
    ...['uv run pytest', 'python3 -m pytest', 'timeout 5 pytest', '/opt/venv/bin/pytest', 'yarn jest'],
    ...['pytest .', 'vitest run . a.test.ts', 'vitest run a.test.ts /elsewhere/b.test.ts', 'vitest run src/'],
    ...['vitest run src/*.test.ts', "vitest run 'src/**/*.test.ts'", 'pytest tests/a.py::test_a[x]'],
    ...['npx vitest run -- a.test.ts', 'jest -- a.test.js', 'pytest -- tests/a.py', 'bazel test -- //a:t'],
    ...['go test ./a -v ./b', 'go test --v ./a', 'go test -v=true ./a'],
    ...['yarn exec vitest run a.test.ts', 'npm exec vitest run a.test.ts', 'npm x vitest run a.test.ts'],
    ...["vitest run '2'>out", 'vitest run \\2>out', 'vitest run "a.test.ts"', 'vitest run < input', 'vitest run > out'],
    ...['vitest run;', 'vitest run # all', 'vitest run ~/a.test.ts ./b.test.ts', 'vitest run a.test.ts -'],
    ...['vitest --reporter verbose list a.test.ts', 'vitest --run doctor', 'jest --verbose false'],
    ...[
      'vitest run --reporter ./custom.ts',
      'vitest run --reporter --coverage a.test.ts',
      'vitest run a.ts --reporter',
    ],
    ...['pytest --tb=wrong', 'pytest --TB=short', 'pytest --noheader', 'jest --verbose=false'],
    ...[
      'bazel test --test_output=streamed //a:t',
      'bazelisk test //a:t',
      'bun test --reporter=dots',
      'yarn run-script test',
    ],
    ...['bazel test //... @other//x', 'bazel test //... //a:t', 'bazel test a'],
  ])('is inexact: %s', command => {
    expect(recognizeTestRun(command, ROOT, ROOT)).toHaveProperty('inexact', true);
  });

  it('is exact in a subdirectory only for a package script', () => {
    expect(recognizeTestRun('npm test', '/repo/apps/web', ROOT)).not.toHaveProperty('inexact');
    for (const command of [
      'pytest',
      'pytest tests/a.py',
      'go test ./...',
      'bazel test //...',
      'cargo test --workspace',
    ])
      expect(recognizeTestRun(command, '/repo/apps/web', ROOT), command).toHaveProperty('inexact', true);
  });

  it('discards a leading environment assignment with a token-like value', () => {
    const result = recognize('API_TOKEN=secret123 GITHUB_TOKEN="ghp_abc" bunx vitest run test/a.test.ts');
    expect(result).toEqual(run('vitest', ['test/a.test.ts']));
    expect(JSON.stringify(result)).not.toMatch(/secret123|ghp_abc|TOKEN/);
  });

  it('normalizes targets to repo-relative POSIX paths and drops paths outside the worktree', () => {
    expect(recognize('pytest tests/test_a.py', '/repo/apps/py')).toEqual(run('pytest', ['apps/py/tests/test_a.py']));
    expect(recognize('pytest ./tests/../tests/test_a.py', '/repo/apps/py')).toEqual(
      run('pytest', ['apps/py/tests/test_a.py']),
    );
    expect(recognize('vitest run /repo/test/a.test.ts /elsewhere/b.test.ts')).toEqual(
      run('vitest', ['test/a.test.ts']),
    );
    expect(recognize('vitest run /elsewhere/b.test.ts ../outside.test.ts')).toBeUndefined();
    expect(recognize('bazel test :unit', '/repo/packages/graph')).toEqual(run('bazel-test', ['//packages/graph:unit']));
  });

  it.each([
    ['pytest --api-key s3cr3t tests/a.py', undefined, 's3cr3t'],
    ['jest --env-token sk-live-123 a.test.ts', undefined, 'sk-live-123'],
    ['bazel test //x --define KEY=secret', undefined, 'secret'],
    ['bazel test --remote_header "Authorization: Bearer tok" //x', run('bazel-test', ['//x'], false), 'tok'],
    ['pytest https://user:pw@host/x', undefined, 'pw'],
    ['go test -run X ghp_abcdef123', undefined, 'ghp_abcdef123'],
    ['bazel test @secret_token//x', undefined, 'secret_token'],
  ])('fails closed on secret-looking words: %s', (command, expected, secret) => {
    const result = recognize(command);
    expect(result).toEqual(expected);
    expect(JSON.stringify(result ?? {})).not.toContain(secret);
  });

  it.each([
    'cd apps/threadnote && bunx vitest run',
    "cd 'TOKEN=abc123' ; vitest run",
    "cd 'https://user:pw@example.com' && vitest run",
    'pushd /repo && jest',
    'export CI=1 && cd /repo && vitest run',
    'cd /repo; vitest run',
    'cd /repo\nvitest run',
    'cd /repo || vitest run',
    'cd /repo | vitest run',
    'cd /repo && vitest run | tail',
    'cd /repo && vitest run; echo done',
    'cd /repo && vitest run\n',
    'cd /repo && export CI=1 && vitest run',
    'cd /repo && cd /repo/a && vitest run',
    'cd $(pwd) && vitest run',
    'cd /repo/$NAME && vitest run',
    'cd "/repo/$NAME" && vitest run',
    'cd "/repo/`pwd`" && vitest run',
    'cd "/repo/a\\b" && vitest run',
    'cd "/repo/!!" && vitest run',
    "cd '/repo/a\nb' && vitest run",
    'cd ~/repo && vitest run',
    'cd /repo/../other && vitest run',
    "cd '/repo/..' && vitest run",
    'cd /rep* && vitest run',
    'cd /{repo,other} && vitest run',
    'cd /repo /other && vitest run',
    // Shells read these differently from a word splitter, so the runner may start in another directory.
    'cd /repo >/tmp/x\\&& vitest run',
    'cd /repo<1-2>x && vitest run',
    'cd >&1/repo && vitest run',
    'cd /repo &>/dev/null && vitest run',
    'cd /repo#x && vitest run',
    'cd /repo^x && vitest run',
    'cd /repo/my\\ app && vitest run',
    "cd '/repo'/a && vitest run",
    "cd /repo && A=$'\\'' cd /w1 && vitest run #' vitest run",
    "cd /repo && A=$'\\' vitest run #'",
    "cd /repo && A=$\\\n'\\'' cd /w1 && vitest run #' vitest run",
    'cd /repo && A=$[ vitest <1]',
    'cd /repo && A=1 >! vitest',
  ])('refuses a directory change: %s', command => {
    // The hook recognizes the whole command when there is no accepted leading directory.
    const leading = splitLeadingDirectory(command);
    expect(recognize(leading?.command ?? command)).toBeUndefined();
  });

  it.each([
    ['cd /repo && vitest run', '/repo', run('vitest')],
    [' cd\t/repo/&& vitest run', '/repo/', run('vitest')],
    ["cd '/repo/$a [1]*' && npx pytest /repo/tests/a.py", '/repo/$a [1]*', run('pytest', ['tests/a.py'])],
    ['cd "/repo/it\'s {a}" && pytest /repo/tests/a.py', "/repo/it's {a}", run('pytest', ['tests/a.py'])],
    ['cd "/repo/py" && CI=1 uv run pytest tests/a.py 2>&1', '/repo/py', run('pytest', ['py/tests/a.py'])],
  ])('splits one leading absolute directory: %s', (command, directory, expected) => {
    const leading = splitLeadingDirectory(command);
    expect(leading?.directory).toBe(directory);
    expect(recognize(leading?.command ?? '', directory)).toEqual(expected);
    // Without the split, the caller would use another directory.
    expect(recognize(command)).toBeUndefined();
  });

  it.each([
    'env --chdir=/other vitest run a.test.ts',
    'env --chd=/other vitest run a.test.ts',
    'env -C/other vitest run a.test.ts',
    'env -iC/other vitest run a.test.ts',
    'env -C /other/vitest run a.test.ts',
    'uv run --directory=/other pytest tests/a.py',
    'pnpm exec --dir=/other vitest run a.test.ts',
    'yarn exec --cwd=/other vitest run a.test.ts',
    'npx --prefix=/other vitest run a.test.ts',
    'npm exec --workspace=web vitest run a.test.ts',
    'timeout --unknown=1 60 vitest run a.test.ts',
    'command -v vitest',
  ])('refuses an unknown or directory-changing wrapper option: %s', command => {
    expect(recognize(command)).toBeUndefined();
  });

  it.each([
    ['vitest run', '/repo/TOKEN=abc123'],
    ['go test', '/repo/user@host'],
    ['bazel test :unit', '/repo/a=b'],
  ])('refuses an unsafe stored target for %s from %s', (command, cwd) => {
    expect(recognize(command, cwd)).toBeUndefined();
  });

  it.each([
    'go test ./pkg/... -run TestX',
    'pytest tests/a.py -k slow',
    'python3 -m pytest -k slow',
    'vitest run test/a.test.ts -t "one case"',
    'pnpm exec vitest run -t "parses input"',
    'vitest run --related src/a.ts',
    'jest --findRelatedTests src/a.ts',
    'jest -o src/a.test.ts',
    'jest --onlyChanged',
    'pytest --lf tests/a.py',
    'pytest --sw tests/a.py',
    'pytest --co tests/a.py',
    'cargo test parser -- --nocapture',
    'cargo test --workspace -- --skip slow',
    'cargo test --workspace --lib',
    'bazel test //... -//slow:test',
    'bazel test //x --test_filter=Case',
    'pytest -kslow',
    'pytest -mslow',
    'vitest run --test-name-pattern=foo',
    'vitest run -tfoo',
    'jest --test-name-pattern=foo',
    'jest --test-path-pattern=foo',
    'jest --only-changed',
    'bun test -tfoo',
    'go test --run=TestX ./...',
    'go test -test.run=TestX ./...',
    'cargo test --workspace -- --skip=slow',
  ])('refuses a name or selection filter: %s', command => {
    expect(recognize(command)).toBeUndefined();
  });

  it.each([
    ['bunx vitest run', '/repo/apps/web', undefined],
    ['vitest run test/a.test.ts', '/repo/apps/web', undefined],
    ['vitest run ../..', '/repo/apps/web', undefined],
    ['jest', '/repo/apps/web', undefined],
    ['bun test', '/repo/apps/web', undefined],
    ['pytest', '/repo/apps/py', run('pytest', ['apps/py'], false)],
    ['pytest -o python_files=*.py tests/a.py', '/repo', undefined],
    ['pytest --override-ini=python_files=*.py tests/a.py', '/repo', undefined],
    ['export CI=1 && bunx vitest run', '/repo', run('vitest')],
    ['vitest run --root apps/web', '/repo', run('vitest', [], false)],
    ['vitest run -c vitest.e2e.config.ts', '/repo', run('vitest', [], false)],
    ['vitest run --config vitest.e2e.config.ts apps/threadnote/test/e2e', '/repo', undefined],
    ['jest --rootDir web src/a.test.ts', '/repo', undefined],
    ['npm test -- --watch=false', '/repo/apps/web', undefined],
    ['npm test', '/repo/apps/web', run('npm-test-script', ['apps/web'], false)],
    ['go test -C sub', '/repo', undefined],
    ['jest --rootDir web', '/repo', run('jest', [], false)],
    ['cargo test --manifest-path crates/a/Cargo.toml --workspace', '/repo', run('cargo-test', [], false)],
    ['cargo test -p core --workspace', '/repo', run('cargo-test', [], false)],
    ['go test', '/repo', run('go-test', ['.'], false)],
    ['go test', '/repo/pkg/x', run('go-test', ['pkg/x'], false)],
    ['go test ./...', '/repo/pkg', run('go-test', ['pkg/...'])],
    ['go test -C sub ./...', '/repo', run('go-test', [], false)],
    ['pytest --rootdir sub', '/repo', run('pytest', [], false)],
    ['pytest -c other.ini', '/repo', run('pytest', [], false)],
    ['pytest -n4', '/repo', run('pytest')],
    ['pytest -n4 tests/a.py', '/repo', run('pytest', ['tests/a.py'])],
    ['pytest -xvs tests/a.py', '/repo', run('pytest', ['tests/a.py'])],
    ['pytest -vc other.ini', '/repo', run('pytest', [], false)],
    ['vitest run --reporter=dot', '/repo', run('vitest')],
    ['go test -count=1 ./...', '/repo', run('go-test')],
    ['bazel test //... --test_output=errors', '/repo', run('bazel-test')],
    ['vitest run --unknown-flag=value', '/repo', undefined],
    ['pytest -Zvalue', '/repo', undefined],
    ['pytest -vk slow tests/a.py', '/repo', undefined],
    ['jest -it name a.test.ts', '/repo', undefined],
    ['vitest --someFilter=x a.test.ts', '/repo', undefined],
    ['cargo test --workspace -- --test-threads=1', '/repo', run('cargo-test')],
    ['bazel --output_base=/tmp/b test //...', '/repo', run('bazel-test', [], false)],
    ['bazel test //...', '/repo/packages', run('bazel-test')],
    ['bunx vitest run', '/elsewhere', undefined],
  ])('scopes %s from %s', (command, cwd, expected) => {
    expect(recognize(command, cwd)).toEqual(expected);
  });

  it.each([
    'go test -count=1 github.com/acme/tool/...',
    'echo hi && bunx vitest run',
    'export A=1 >/tmp/x\\;vitest run',
    "export A=$'\\';vitest run #'",
    'export A=$"x";vitest run',
    'A=$[ vitest <1]',
    'A=1 >&1vitest',
    'A=1 >& vitest',
    'A=1 &>! vitest',
    'export A=${x:- ;vitest run #}',
    'export A="${x:-"};vitest run #"}"',
    'npm ci; npm test',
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
    'go build ./...',
    'cargo build',
    'bazel build //...',
    'bazel test',
    'bunx vitest run "unterminated',
  ])('does not recognize %s', command => {
    expect(recognize(command)).toBeUndefined();
  });
});
