import {Array as EffectArray, Record as EffectRecord, String as EffectString} from 'effect';
import {describe, expect, it, onTestFinished} from 'vitest';
import {execFileSync} from '@threadnote/testing/node-child-process';
import {mkdir, mkdtemp, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {withoutGitRepositoryEnvironment} from '@threadnote/testing/git-environment';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  NATIVE_VECTOR_READER_FILES,
  loadNativeVectorReader,
  nativeVectorReaderSourceSha256,
  nativeVectorReaderTarget,
  parseNativeVectorReaderManifest,
  nativeVectorReaderBuildEnvironmentSha256,
  sameNativeVectorReaderBuildInfo,
} from '../../src/vector/native-reader-payload.js';

const buildInfo = {
  protocolVersion: 2,
  napiVersion: 6,
  crtStatic: false,
  deploymentTarget: '13.0',
  crateVersion: '0.1.0',
  sqliteVersion: '3.54.1',
  sqliteSourceId: 'sqlite-source-id',
  target: 'aarch64-apple-darwin',
  rustVersion: '1.89.0',
  sourceCommit: EffectString.repeat(40)('a'),
  sourceTree: EffectString.repeat(40)('b'),
  lockSha256: EffectString.repeat(64)('c'),
  toolchainSha256: EffectString.repeat(64)('c'),
  buildEnvironmentSha256: nativeVectorReaderBuildEnvironmentSha256({compiler: 'fixture'}),
  sourceSha256: EffectString.repeat(64)('d'),
} as const;
const manifest = {
  schemaVersion: 1,
  binary: 'threadnote-vector-reader.node',
  binarySha256: EffectString.repeat(64)('e'),
  bunTarget: 'bun-darwin-arm64',
  development: true,
  sourceRoot: '/test-checkout',
  buildEnvironment: {compiler: 'fixture'},
  buildInfo,
};

describe('native vector payload contract', () => {
  it('fails missing required source capability before attempting native execution', async () => {
    const system = {
      platform: 'darwin' as const,
      architecture: 'arm64',
      executablePath: '/test/bun',
      environment: () => ({}),
    };
    await expect(loadNativeVectorReader(system)).rejects.toThrow('Required native vector reader');
  });
  it('maps all eight verified target profiles and keeps GNU distinct from musl', () => {
    expect(
      EffectArray.map(
        [
          'bun-darwin-arm64',
          'bun-darwin-x64',
          'bun-linux-arm64',
          'bun-linux-arm64-musl',
          'bun-linux-x64-baseline',
          'bun-linux-x64-baseline-musl',
          'bun-windows-arm64',
          'bun-windows-x64-baseline',
        ],
        nativeVectorReaderTarget,
      ),
    ).toEqual([
      'aarch64-apple-darwin',
      'x86_64-apple-darwin',
      'aarch64-unknown-linux-gnu',
      'aarch64-unknown-linux-musl',
      'x86_64-unknown-linux-gnu',
      'x86_64-unknown-linux-musl',
      'aarch64-pc-windows-msvc',
      'x86_64-pc-windows-msvc',
    ]);
    expect(nativeVectorReaderTarget('unknown')).toBeUndefined();
  });
  it('requires target, ABI, source and binary identity', () => {
    expect(parseNativeVectorReaderManifest(manifest)).toEqual(manifest);
    for (const changed of [
      {...manifest, binary: '../reader.node'},
      {...manifest, binarySha256: 'bad'},
      {...manifest, bunTarget: 'bun-linux-x64-baseline'},
      {...manifest, development: undefined},
      ...EffectArray.map(
        [
          {napiVersion: 5},
          {protocolVersion: 1},
          {rustVersion: '1.90.0'},
          {sqliteVersion: '3.54.0'},
          {sourceCommit: 'development'},
          {lockSha256: ''},
        ],
        change => ({...manifest, buildInfo: {...buildInfo, ...change}}),
      ),
    ])
      expect(() => parseNativeVectorReaderManifest(changed)).toThrow();
  });
  it('compares build metadata by keys regardless of export object order', () => {
    expect(
      sameNativeVectorReaderBuildInfo(EffectRecord.fromEntries(EffectRecord.toEntries(buildInfo).reverse()), buildInfo),
    ).toBe(true);
    expect(sameNativeVectorReaderBuildInfo({...buildInfo, target: 'x86_64-unknown-linux-gnu'}, buildInfo)).toBe(false);
    expect(sameNativeVectorReaderBuildInfo({...buildInfo, unexpected: true}, buildInfo)).toBe(false);
  });
});

const NATIVE_BYTES = 'fixture-native-bytes';

/** A checkout whose native source matches the artifact and whose commit and tree never do. */
async function bootstrapFixture(development: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'threadnote-native-checkout-'));
  onTestFinished(() => rm(root, {force: true, recursive: true}));
  const crate = join(root, 'packages', 'recall', 'native-vector-reader');
  await mkdir(join(crate, 'src'), {recursive: true});
  for (const name of NATIVE_VECTOR_READER_FILES) await writeFile(join(crate, name), `fixture ${name}`);
  const git = (...args: readonly string[]) =>
    execFileSync('git', [...args], {cwd: root, env: withoutGitRepositoryEnvironment(), stdio: 'ignore'});
  git('init', '-q');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'fixture',
  );
  const manifestPath = join(root, 'manifest.json');
  await writeFile(join(root, 'threadnote-vector-reader.node'), NATIVE_BYTES);
  const sourceSha256 = await nativeVectorReaderSourceSha256(crate);
  const {sourceRoot: _parseFixtureSourceRoot, ...base} = manifest;
  await writeFile(
    manifestPath,
    JSON.stringify({
      ...base,
      development,
      binarySha256: sha256HexSync(NATIVE_BYTES),
      ...(development ? {sourceRoot: root} : {}),
      buildInfo: {...buildInfo, sourceSha256},
    }),
  );
  return {
    crate,
    sourceSha256,
    system: {
      platform: 'darwin' as const,
      architecture: 'arm64',
      executablePath: '/test/bun',
      environment: () => ({
        ...withoutGitRepositoryEnvironment(),
        THREADNOTE_NATIVE_VECTOR_READER_MANIFEST: manifestPath,
        THREADNOTE_NATIVE_VECTOR_READER_SOURCE_ROOT: root,
      }),
    },
  };
}

describe('bootstrapped development artifact identity', () => {
  it('admits a development artifact whose checkout moved to another commit', async () => {
    const {crate, sourceSha256, system} = await bootstrapFixture(true);
    // A readable crate that still hashes to the artifact leaves the checkout as the only identity the load can fail.
    expect(await nativeVectorReaderSourceSha256(crate)).toBe(sourceSha256);
    const outcome = await loadNativeVectorReader(system).then(
      () => 'the fixture binary loaded',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    // Every refusal of the loader names the native vector reader, so this load reached process.dlopen.
    expect(outcome).not.toBe('the fixture binary loaded');
    expect(outcome).not.toMatch(/native vector reader/iu);
  });
  it('refuses a development artifact once a native source file changes, and names the repair', async () => {
    const {crate, system} = await bootstrapFixture(true);
    await writeFile(join(crate, 'src', 'lib.rs'), 'fixture src/lib.rs after an edit');
    await expect(loadNativeVectorReader(system)).rejects.toThrow(
      'differs from current native source. Run bun run native:bootstrap.',
    );
  });
  it('keeps the checkout identity of a non-development artifact', async () => {
    const {system} = await bootstrapFixture(false);
    await expect(loadNativeVectorReader(system)).rejects.toThrow('differs from current checkout.');
  });
});
