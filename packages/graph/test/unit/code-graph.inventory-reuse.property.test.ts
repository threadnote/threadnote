import {Array as EffectArray} from 'effect';
import {fcProp} from '@threadnote/testing/fast-check-property';
import {describe, expect, it} from '@effect/vitest';
import * as FC from 'fast-check';
import {
  codeGraphAttributionContextFilesForReceipt,
  decodeCodeGraphInventoryReuseReceipt,
  encodeCodeGraphInventoryReuseReceipt,
} from '@threadnote/graph/inventory/reuse';
import {discoverPackages} from '@threadnote/graph/extractor';
import {resolvePackageSubpath} from '../../src/extractor_package_exports.js';
import {retainResolutionContext} from '@threadnote/graph/inventory/content';
import {BUILTIN_LANGUAGE_PACK_REGISTRY} from '@threadnote/graph/languages/registry';
import {CODE_GRAPH_INVENTORY_EXCLUSION_REASONS} from '@threadnote/graph/inventory/policy';
import {CODE_GRAPH_INVENTORY_REUSE_RECEIPT_VERSION} from '@threadnote/graph/store/models';
import {mergeCodeGraphWorkspaces} from '@threadnote/graph/workspace';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';
import {Option as EffectOption} from 'effect';

const emptyWorkspace = mergeCodeGraphWorkspaces([]);

describe('code graph inventory reuse receipts', () => {
  it('retains only manifests consumed by repository attribution', () => {
    const file = (path: string, content: string) => ({
      blobId: `blob:${path}`,
      content,
      contentHash: Effect.pipe('a', EffectString.repeat(64)),
      language: 'fixture',
      mode: '100644',
      path,
      size: new TextEncoder().encode(content).byteLength,
      source: 'commit' as const,
    });
    const files = [
      file('package.json', '{"name":"root"}'),
      file('packages/app/tsconfig.json', '{"compilerOptions":{"baseUrl":"."}}'),
      file('pom.xml', '<project/>'),
      file('packages/app/BUILD.bazel', 'java_library(name = "app")'),
    ];

    expect(
      EffectOption.getOrUndefined(
        EffectOption.map(
          EffectOption.fromNullishOr(codeGraphAttributionContextFilesForReceipt(files, BUILTIN_LANGUAGE_PACK_REGISTRY)),
          __effectArrayReceiver => EffectArray.map(__effectArrayReceiver, item => item.path),
        ),
      ),
    ).toEqual(['package.json', 'packages/app/tsconfig.json']);
  });

  it('keeps a JSONC tsconfig with comments and trailing commas as attribution context', () => {
    const content =
      '{\n  // TypeScript accepts JSONC.\n  "compilerOptions": {"paths": {"@lib/*": ["src/lib/*"],},},\n}\n';
    const tsconfig = retainResolutionContext(
      {
        blobId: 'blob:tsconfig.json',
        content,
        contentHash: Effect.pipe('a', EffectString.repeat(64)),
        language: 'fixture',
        mode: '100644',
        path: 'tsconfig.json',
        size: new TextEncoder().encode(content).byteLength,
        source: 'commit',
      },
      BUILTIN_LANGUAGE_PACK_REGISTRY,
    );
    const retained = codeGraphAttributionContextFilesForReceipt([tsconfig], BUILTIN_LANGUAGE_PACK_REGISTRY);

    expect(EffectArray.map(retained ?? [], item => item.path)).toEqual(['tsconfig.json']);
    expect(retained?.[0]?.content).toContain('"@lib/*"');
  });

  it('resolves package subpaths from retained manifests', () => {
    const retain = (path: string, manifest: unknown) => {
      const content = JSON.stringify(manifest);
      return retainResolutionContext(
        {
          blobId: `blob:${path}`,
          content,
          contentHash: Effect.pipe('a', EffectString.repeat(64)),
          language: 'fixture',
          mode: '100644',
          path,
          size: new TextEncoder().encode(content).byteLength,
          source: 'commit',
        },
        BUILTIN_LANGUAGE_PACK_REGISTRY,
      );
    };
    const packages = discoverPackages([
      retain('packages/a/package.json', {
        exports: {
          '.': './src/index.ts',
          './cond': {default: './src/cond.ts', import: './src/cond.ts'},
          './amb': {import: './x.js', require: './y.cjs'},
          './escape': './../../outside.ts',
          './*': './src/*.ts',
          './feat/*': './src/feat.ts',
          './feature/*': './src/f/*.ts',
          './feature/private/*': null,
          './feature/secret': {default: './src/secret.ts', node: null},
          './util': './src/util.ts',
        },
        name: '@ws/a',
      }),
      retain('packages/c/package.json', {exports: {'./x': './x.ts'}, name: '@ws/c'}),
      retain('packages/legacy/package.json', {name: 'legacy'}),
    ]).uniqueByName;
    const resolve = (specifier: string) => resolvePackageSubpath(specifier, packages);

    expect(resolve('@ws/a/util')).toBe('packages/a/src/util.ts');
    expect(resolve('@ws/a/cond')).toBe('packages/a/src/cond.ts');
    expect(resolve('@ws/a/feature/x')).toBe('packages/a/src/f/x.ts');
    expect(resolve('legacy/lib/old')).toBe('packages/legacy/lib/old');
    expect(resolve('@ws/a/other')).toBe('packages/a/src/other.ts');
    expect(resolve('@ws/c/y')).toBeUndefined();
    expect(resolve('@ws/a/feature/private/y')).toBeUndefined();
    expect(resolve('@ws/a/feature/secret')).toBeUndefined();
    expect(resolve('@ws/a/amb')).toBeUndefined();
    expect(resolve('@ws/a/feat/x')).toBeUndefined();
    expect(resolve('@ws/a/escape')).toBeUndefined();
    expect(resolve('legacy/../../x')).toBeUndefined();
  });

  fcProp(
    it,
    'round-trips bounded admission evidence without changing its normalized workspace',
    {
      diagnostics: FC.array(FC.string({maxLength: 80}), {maxLength: 8}),
      skipped: FC.integer({max: 1_000_000, min: 0}),
    },
    ({diagnostics, skipped}) => {
      const receipt = {
        attributionFiles: [
          {
            blobId: 'blob:package',
            content: '{"name":"fixture"}',
            contentHash: Effect.pipe('c', EffectString.repeat(64)),
            language: 'json',
            mode: '100644',
            path: 'package.json',
            size: 18,
            source: 'commit' as const,
          },
        ],
        contract: Effect.pipe('a', EffectString.repeat(64)),
        diagnostics,
        environmentFingerprint: Effect.pipe('b', EffectString.repeat(64)),
        includeOpaqueCorpusAssets: true,
        policyExclusions: {
          bytes: 0,
          files: 0,
          policyVersion: 2,
          reasons: EffectArray.map(CODE_GRAPH_INVENTORY_EXCLUSION_REASONS, reason => ({bytes: 0, files: 0, reason})),
        },
        skipped,
        version: CODE_GRAPH_INVENTORY_REUSE_RECEIPT_VERSION,
        workspace: emptyWorkspace,
      } as const;

      expect(decodeCodeGraphInventoryReuseReceipt(encodeCodeGraphInventoryReuseReceipt(receipt))).toEqual(receipt);
    },
    {fastCheck: {numRuns: 100}},
  );

  fcProp(
    it,
    'rejects arbitrary non-receipt payloads instead of trusting persisted JSON',
    {
      payload: FC.string({maxLength: 2_000}).filter(
        payload => !Effect.pipe(payload, EffectString.trimStart, EffectString.startsWith('{')),
      ),
    },
    ({payload}) => {
      expect(decodeCodeGraphInventoryReuseReceipt(payload)).toBeUndefined();
    },
    {fastCheck: {numRuns: 100}},
  );
});
