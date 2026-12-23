import {fcEffectProp} from '@threadnote/testing/fast-check-property';
import {describe, expect, it as effectIt} from '@effect/vitest';
import {Effect, FileSystem} from 'effect';
import * as FC from 'fast-check';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {runMcpInstall} from '@threadnote/threadnote/mcp/index';
import {
  DEFAULT_MCP_TOOLSET,
  isCursorCloudPersonalToolset,
  mcpToolCapabilities,
  parseMcpToolset,
  type McpToolset,
} from '@threadnote/threadnote/mcp/toolset';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {provideTestLayer} from '../helpers/effect-layer.js';

const PERSONAL_STDIO_TOOLSETS = ['core', 'full'] as const satisfies readonly McpToolset[];

const PERSONAL_STDIO_CAPABILITIES = {
  graphLocal: true,
  lifecycle: true,
  memoryPublish: true,
} as const;

function runtime(home: string): RuntimeConfig {
  return {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: `${home}/seed-manifest.yaml`,
    user: 'tester',
  };
}

describe('shared-first local personal floor', () => {
  effectIt.effect('defaults stdio MCP to coding', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-local-floor-mcp-'});
        expect(DEFAULT_MCP_TOOLSET).toBe('coding');
        const output = yield* captureConsole(runMcpInstall(runtime(home), 'codex', {})).pipe(
          Effect.map(result => result.output),
        );
        expect(output).toContain('THREADNOTE_MCP_TOOLSET=coding');
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  fcEffectProp(
    effectIt,
    'personal stdio toolsets keep local graph and Git-publishable memory',
    {toolset: FC.constantFrom(...PERSONAL_STDIO_TOOLSETS)},
    ({toolset}) =>
      Effect.sync(() => {
        const capabilities = mcpToolCapabilities(parseMcpToolset(toolset));
        expect(isCursorCloudPersonalToolset(toolset)).toBe(false);
        expect(capabilities).toEqual(expect.objectContaining(PERSONAL_STDIO_CAPABILITIES));
      }),
  );
});
