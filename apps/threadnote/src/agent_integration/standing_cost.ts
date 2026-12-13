import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN} from '@threadnote/protocol/agent-response';
import {
  CLAUDE_CODE_ALWAYS_LOAD_META_KEY,
  EffectMcpServerAdapter,
  MCP_PROGRESS_HEARTBEAT_MILLISECONDS,
} from '../effect/ai/mcp.js';
import {mcpServerInstructions, registerTools} from '../mcp/server/index.js';
import {DEFAULT_MCP_TOOLSET} from '../mcp/toolset.js';
import {CODEX_RESUME_ADDITIONAL_CONTEXT_LIMIT} from '../codex/hooks.js';
import {renderSessionStartRecallQueue, renderSessionStartUpdateBanner} from '../hooks.js';
import {AGENT_SKILLS, CODEX_CLOUD_PERSONAL_AGENT_SKILLS, CURSOR_CLOUD_PERSONAL_AGENT_SKILLS} from './skills.js';

/**
 * Standing cost is what a host pays on every session before the agent asks Threadnote for anything: up-front tool
 * schemas, instruction blocks, MCP server instructions, skill descriptions, and SessionStart-class output.
 */
export const STANDING_COST_BUDGETS = {
  /** Compact JSON of name, description and inputSchema for every tool in the default toolset. */
  toolsetSchemaBytes: 12_288,
  /** Trim target for the default toolset; the remainder is headroom for later tools. */
  toolsetSchemaTargetBytes: 11_264,
  /** Claude Code loads tools with the always-load meta up front; every other tool stays behind ToolSearch. */
  upfrontToolBytes: 0,
  instructionBlockCharacters: 600,
  sessionStartBytes: 1_024,
  serverInstructionsCharacters: 600,
  skillDescriptionCharacters: 300,
  skillDescriptionsPerHostCharacters: 1_536,
  /**
   * Codex resume preload (UserPromptSubmit, once per evidence generation): its existing 800-token delivery cap at 3
   * bytes per token. It is measured apart from SessionStart so that raising the cap fails here.
   */
  codexResumeContextBytes: 2_400,
} as const;

export const STANDING_COST_HOSTS = ['claude', 'codex', 'cursor'] as const;
export type StandingCostHost = (typeof STANDING_COST_HOSTS)[number];

export interface StandingCostTool {
  readonly description: string | undefined;
  readonly inputSchema: unknown;
  readonly meta: Readonly<Record<string, unknown>> | undefined;
  readonly name: string;
}

export interface StandingCostSkill {
  readonly description: string;
  readonly name: string;
}

/** One instruction surface a host installs; `profile` is `default` or a cloud profile. */
export interface StandingCostProfile {
  readonly instructionBlock: string;
  readonly profile: string;
  /** MCP `initialize` instructions; a CLI-only profile installs none. */
  readonly serverInstructions?: string;
  readonly skills: readonly StandingCostSkill[];
}

export interface StandingCostHostPieces {
  readonly host: StandingCostHost;
  readonly profiles: readonly StandingCostProfile[];
  /** Worst-case Codex resume preload bytes; Codex only. */
  readonly resumeContextBytes?: number;
  /** Worst-case SessionStart-class output; hosts without a SessionStart hook omit it. */
  readonly sessionStart?: string;
  readonly tools: readonly StandingCostTool[];
}

export interface StandingCostLine {
  readonly budget: number;
  readonly detail?: string;
  readonly measured: number;
  readonly ok: boolean;
  readonly piece: string;
  readonly unit: 'bytes' | 'characters';
}

const utf8Encoder = new TextEncoder();
const utf8Bytes = (text: string) => utf8Encoder.encode(text).byteLength;
const characters = (text: string) => [...text].length;
const repeat = (text: string, count: number) => EffectString.repeat(count)(text);

export function toolSchemaBytes(tool: StandingCostTool): number {
  return utf8Bytes(JSON.stringify({name: tool.name, description: tool.description, inputSchema: tool.inputSchema}));
}

export function toolsetSchemaBytes(tools: readonly StandingCostTool[]): number {
  return EffectArray.reduce(tools, 0, (total, tool) => total + toolSchemaBytes(tool));
}

const line = (
  piece: string,
  measured: number,
  budget: number,
  unit: StandingCostLine['unit'],
  detail?: string,
): StandingCostLine => ({budget, measured, ok: measured <= budget, piece, unit, ...(detail ? {detail} : {})});

const profileSuffix = (profile: StandingCostProfile) => (profile.profile === 'default' ? '' : `[${profile.profile}]`);

/** Pure measurement: one line per host and piece, so a regression names the piece that grew. */
export function measureStandingCost(hosts: readonly StandingCostHostPieces[]): readonly StandingCostLine[] {
  return EffectArray.flatMap(hosts, pieces => {
    const {host} = pieces;
    const toolLines =
      host === 'claude'
        ? (() => {
            const upfront = EffectArray.filter(
              pieces.tools,
              tool => tool.meta?.[CLAUDE_CODE_ALWAYS_LOAD_META_KEY] === true,
            );
            return [
              line(
                `${host}/upfront-tools`,
                toolsetSchemaBytes(upfront),
                STANDING_COST_BUDGETS.upfrontToolBytes,
                'bytes',
                upfront.length === 0
                  ? '0 tools'
                  : `${upfront.length} tools: ${EffectArray.join(
                      EffectArray.map(upfront, tool => tool.name),
                      ', ',
                    )}`,
              ),
            ];
          })()
        : [
            line(
              `${host}/toolset-schema`,
              toolsetSchemaBytes(pieces.tools),
              STANDING_COST_BUDGETS.toolsetSchemaBytes,
              'bytes',
              `${pieces.tools.length} tools`,
            ),
          ];
    const sessionLines =
      pieces.sessionStart === undefined
        ? []
        : [
            line(
              `${host}/session-start`,
              utf8Bytes(pieces.sessionStart),
              STANDING_COST_BUDGETS.sessionStartBytes,
              'bytes',
            ),
          ];
    const resumeLines =
      pieces.resumeContextBytes === undefined
        ? []
        : [
            line(
              `${host}/resume-context`,
              pieces.resumeContextBytes,
              STANDING_COST_BUDGETS.codexResumeContextBytes,
              'bytes',
              'per-prompt preload cap',
            ),
          ];
    const profileLines = EffectArray.flatMap(pieces.profiles, profile => {
      const suffix = profileSuffix(profile);
      const largest = EffectArray.reduce(
        profile.skills,
        undefined as StandingCostSkill | undefined,
        (current, skill) =>
          current === undefined || characters(skill.description) > characters(current.description) ? skill : current,
      );
      return [
        line(
          `${host}/instruction-block${suffix}`,
          characters(profile.instructionBlock),
          STANDING_COST_BUDGETS.instructionBlockCharacters,
          'characters',
        ),
        ...(profile.serverInstructions === undefined
          ? []
          : [
              line(
                `${host}/server-instructions${suffix}`,
                characters(profile.serverInstructions),
                STANDING_COST_BUDGETS.serverInstructionsCharacters,
                'characters',
              ),
            ]),
        line(
          `${host}/skill-descriptions${suffix}`,
          EffectArray.reduce(profile.skills, 0, (total, skill) => total + characters(skill.description)),
          STANDING_COST_BUDGETS.skillDescriptionsPerHostCharacters,
          'characters',
          `${profile.skills.length} skills`,
        ),
        line(
          `${host}/skill-description-max${suffix}`,
          largest === undefined ? 0 : characters(largest.description),
          STANDING_COST_BUDGETS.skillDescriptionCharacters,
          'characters',
          largest?.name,
        ),
      ];
    });
    return [...toolLines, ...sessionLines, ...resumeLines, ...profileLines];
  });
}

export function formatStandingCostLine(entry: StandingCostLine): string {
  return `${entry.ok ? 'ok  ' : 'FAIL'} ${entry.piece} ${entry.measured}/${entry.budget} ${entry.unit}${
    entry.detail ? ` (${entry.detail})` : ''
  }`;
}

/**
 * The largest SessionStart-class output the renderer can produce: the update banner with oversized versions, then the
 * queue with an oversized project, an oversized warning, and pointers of every length up to well past the budget.
 */
export function worstCaseSessionStartOutput(): string {
  const banner = renderSessionStartUpdateBanner(repeat('9', 80), repeat('9', 80));
  const warning = `Recall warning: ${repeat('é', 400)}`;
  const candidates = EffectArray.flatMap(EffectArray.range(1, 60), step => {
    const uriLength = step * 10;
    const uris = EffectArray.map(
      EffectArray.range(1, 6),
      index => `threadnote://user/me/memories/handoffs/${index}/${repeat('x', uriLength)}.md`,
    );
    const recall = EffectArray.join(
      [warning, ...EffectArray.map(uris, (uri, index) => `${index + 1}. memory · rank 0.70 · ${uri}`)],
      '\n',
    );
    return [`${banner}\n${renderSessionStartRecallQueue(repeat('p', 200), recall)}\n`];
  });
  return EffectArray.reduce(candidates, '', (largest, candidate) =>
    utf8Bytes(candidate) > utf8Bytes(largest) ? candidate : largest,
  );
}

const PLACEHOLDER_RUNTIME_CONFIG = {
  account: 'standing-cost',
  agentContextHome: '/standing-cost',
  agentId: 'standing-cost',
  manifestPath: '/standing-cost/manifest.yaml',
  user: 'standing-cost',
} as const;

/** The default toolset as `tools/list` advertises it, registered into an in-memory registry without a server. */
export function defaultToolsetTools(): readonly StandingCostTool[] {
  const registry = new EffectMcpServerAdapter('threadnote-standing-cost', '0.0.0', '');
  registerTools(
    registry,
    PLACEHOLDER_RUNTIME_CONFIG,
    DEFAULT_MCP_TOOLSET,
    {heartbeatMilliseconds: MCP_PROGRESS_HEARTBEAT_MILLISECONDS},
    false,
  );
  return registry.advertisedTools();
}

const frontmatterDescription = (content: string) =>
  EffectString.trim(/^description:\s*(.*)$/m.exec(content)?.[1] ?? '');

/** Reads the real installed pieces for every host from a source checkout or packaged tool root. */
export const gatherStandingCostPieces = Effect.fn('standingCost.gather')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (...segments: readonly string[]) =>
    fs.readFileString(path.join(root, ...segments)).pipe(Effect.map(EffectString.trim));
  const skills = (profileRoot: readonly string[], names: readonly string[]) =>
    Effect.forEach(names, name =>
      read(...profileRoot, 'agent-skills', name, 'SKILL.md').pipe(
        Effect.map(content => ({description: frontmatterDescription(content), name})),
      ),
    );
  const defaultProfile: StandingCostProfile = {
    instructionBlock: yield* read('config', 'agent-instructions.md'),
    profile: 'default',
    serverInstructions: mcpServerInstructions(DEFAULT_MCP_TOOLSET),
    skills: yield* skills(['config'], AGENT_SKILLS),
  };
  const codexCloudRoot = ['config', 'agent-profiles', 'codex-cloud-personal'] as const;
  const cursorCloudRoot = ['config', 'agent-profiles', 'cursor-cloud-personal'] as const;
  const codexStartSkill = yield* read(...codexCloudRoot, 'start-skill.md');
  const codexCloud: StandingCostProfile = {
    instructionBlock: yield* read(...codexCloudRoot, 'agent-instructions.md'),
    profile: 'codex-cloud-personal',
    // Personal Codex Cloud uses the CLI, so it installs no MCP server instructions.
    skills: [
      ...(yield* skills(codexCloudRoot, CODEX_CLOUD_PERSONAL_AGENT_SKILLS)),
      {description: frontmatterDescription(codexStartSkill), name: 'threadnote-start'},
    ],
  };
  const cursorCloud: StandingCostProfile = {
    instructionBlock: yield* read(...cursorCloudRoot, 'agent-instructions.md'),
    profile: 'cursor-cloud-personal',
    serverInstructions: mcpServerInstructions('cursor-cloud-personal'),
    skills: yield* skills(cursorCloudRoot, CURSOR_CLOUD_PERSONAL_AGENT_SKILLS),
  };
  const tools = defaultToolsetTools();
  const sessionStart = worstCaseSessionStartOutput();
  return [
    {host: 'claude', profiles: [defaultProfile], sessionStart, tools},
    {
      host: 'codex',
      profiles: [defaultProfile, codexCloud],
      resumeContextBytes: CODEX_RESUME_ADDITIONAL_CONTEXT_LIMIT * AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN,
      tools,
    },
    // Cursor injects the same queue as `additional_context`, without the trailing console newline.
    {
      host: 'cursor',
      profiles: [defaultProfile, cursorCloud],
      sessionStart: EffectString.slice(0, -1)(sessionStart),
      tools,
    },
  ] as const satisfies readonly StandingCostHostPieces[];
});
