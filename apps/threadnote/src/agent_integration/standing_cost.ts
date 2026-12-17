import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN} from '@threadnote/protocol/agent-response';
import {
  type AdvertisedMcpTool,
  CLAUDE_CODE_ALWAYS_LOAD_META_KEY,
  EffectMcpServerAdapter,
  MCP_PROGRESS_HEARTBEAT_MILLISECONDS,
} from '../effect/ai/mcp.js';
import {mcpServerInstructions, registerTools} from '../mcp/server/index.js';
import {DEFAULT_MCP_TOOLSET} from '../mcp/toolset.js';
import {CODEX_RESUME_ADDITIONAL_CONTEXT_LIMIT} from '../codex/hooks.js';
import {composeSessionStartOutput, renderSessionStartMemoryQueue, renderSessionStartUpdateBanner} from '../hooks.js';
import {encodedMcpBytes} from '../text/utf8.js';
import {decode} from '../dev_skills/files.js';
import {parseDevSkillsInventory} from '../dev_skills/manifest.js';
import {agentInstructions} from './instructions.js';
import {AGENT_SKILLS, CODEX_CLOUD_PERSONAL_AGENT_SKILLS, CURSOR_CLOUD_PERSONAL_AGENT_SKILLS} from './skills.js';

/**
 * Standing cost is what a host pays on every session before the agent asks Threadnote for anything: up-front tool
 * schemas, instruction blocks, MCP server instructions, skill descriptions, and SessionStart-class output.
 */
export const STANDING_COST_BUDGETS = {
  /** Compact JSON of name, description and inputSchema for every tool in the advertised toolset. */
  toolsetSchemaBytes: 12_288,
  /** Trim target for the steady default toolset; the remainder is headroom for later tools. */
  toolsetSchemaTargetBytes: 11_264,
  /** Claude Code loads tools with the always-load meta up front; every other tool stays behind ToolSearch. */
  upfrontToolBytes: 0,
  instructionBlockCharacters: 750,
  /**
   * SessionStart-class output, measured before the hook's final byte guard. A literal on purpose, so queue growth or a
   * raised `SESSION_START_OUTPUT_MAXIMUM_BYTES` fails here instead of being hidden by the guard.
   */
  sessionStartBytes: 1_024,
  serverInstructionsCharacters: 600,
  skillDescriptionCharacters: 300,
  skillDescriptionsPerHostCharacters: 1_536,
  /**
   * Codex resume preload (UserPromptSubmit, once per evidence generation), measured apart from SessionStart. A literal
   * on purpose: the measurement derives from `CODEX_RESUME_ADDITIONAL_CONTEXT_LIMIT`, so raising that limit fails here.
   */
  codexResumeContextBytes: 2_400,
} as const;

export type StandingCostHost = 'claude' | 'codex' | 'cursor';

export interface StandingCostSkill {
  readonly description: string;
  readonly name: string;
}

/** One installed surface; `profile` is `default`, a cloud profile, or a `+dev-skills` variant. */
export interface StandingCostProfile {
  readonly instructionBlock?: string;
  readonly profile: string;
  /** MCP `initialize` instructions; a CLI-only profile installs none. */
  readonly serverInstructions?: string;
  readonly skills: readonly StandingCostSkill[];
}

export interface StandingCostHostPieces {
  /** The toolset while an activation challenge is pending, which adds the activation-proof tool. */
  readonly activationPendingTools?: readonly AdvertisedMcpTool[];
  readonly host: StandingCostHost;
  readonly profiles: readonly StandingCostProfile[];
  /** Worst-case Codex resume preload bytes; Codex only. */
  readonly resumeContextBytes?: number;
  /** Worst-case SessionStart-class output as the host injects it; hosts without the hook omit it. */
  readonly sessionStart?: string;
  readonly tools: readonly AdvertisedMcpTool[];
}

export interface StandingCostLine {
  readonly budget: number;
  readonly detail?: string;
  readonly measured: number;
  readonly ok: boolean;
  readonly piece: string;
  readonly unit: 'bytes' | 'characters';
}

const characters = (text: string) => [...text].length;

export function toolsetSchemaBytes(tools: readonly AdvertisedMcpTool[]): number {
  return EffectArray.reduce(
    tools,
    0,
    (total, tool) =>
      total + encodedMcpBytes({name: tool.name, description: tool.description, inputSchema: tool.inputSchema}),
  );
}

const line = (
  piece: string,
  measured: number,
  budget: number,
  unit: StandingCostLine['unit'],
  detail?: string,
): StandingCostLine => ({budget, measured, ok: measured <= budget, piece, unit, ...(detail ? {detail} : {})});

function toolLines(pieces: StandingCostHostPieces): readonly StandingCostLine[] {
  const {host} = pieces;
  if (host === 'claude') {
    const upfront = EffectArray.filter(pieces.tools, tool => tool.meta?.[CLAUDE_CODE_ALWAYS_LOAD_META_KEY] === true);
    const names = EffectArray.join(
      EffectArray.map(upfront, tool => tool.name),
      ', ',
    );
    return [
      line(
        `${host}/upfront-tools`,
        toolsetSchemaBytes(upfront),
        STANDING_COST_BUDGETS.upfrontToolBytes,
        'bytes',
        upfront.length === 0 ? '0 tools' : `${upfront.length} tools: ${names}`,
      ),
    ];
  }
  const toolset = (suffix: string, tools: readonly AdvertisedMcpTool[]) =>
    line(
      `${host}/toolset-schema${suffix}`,
      toolsetSchemaBytes(tools),
      STANDING_COST_BUDGETS.toolsetSchemaBytes,
      'bytes',
      `${tools.length} tools`,
    );
  return [
    toolset('', pieces.tools),
    ...(pieces.activationPendingTools === undefined
      ? []
      : [toolset('[activation-pending]', pieces.activationPendingTools)]),
  ];
}

function profileLines(host: StandingCostHost, profile: StandingCostProfile): readonly StandingCostLine[] {
  const suffix = profile.profile === 'default' ? '' : `[${profile.profile}]`;
  const skills = profile.skills;
  const largest = EffectArray.reduce(skills, undefined as StandingCostSkill | undefined, (current, skill) =>
    current === undefined || characters(skill.description) > characters(current.description) ? skill : current,
  );
  return [
    ...(profile.instructionBlock === undefined
      ? []
      : [
          line(
            `${host}/instruction-block${suffix}`,
            characters(profile.instructionBlock),
            STANDING_COST_BUDGETS.instructionBlockCharacters,
            'characters',
          ),
        ]),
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
      EffectArray.reduce(skills, 0, (total, skill) => total + characters(skill.description)),
      STANDING_COST_BUDGETS.skillDescriptionsPerHostCharacters,
      'characters',
      `${skills.length} skills`,
    ),
    line(
      `${host}/skill-description-max${suffix}`,
      largest === undefined ? 0 : characters(largest.description),
      STANDING_COST_BUDGETS.skillDescriptionCharacters,
      'characters',
      largest?.name,
    ),
  ];
}

/** Pure measurement: one line per host and piece, so a regression names the piece that grew. */
export function measureStandingCost(hosts: readonly StandingCostHostPieces[]): readonly StandingCostLine[] {
  return EffectArray.flatMap(hosts, pieces => [
    ...toolLines(pieces),
    ...(pieces.sessionStart === undefined
      ? []
      : [
          line(
            `${pieces.host}/session-start`,
            encodedMcpBytes(pieces.sessionStart),
            STANDING_COST_BUDGETS.sessionStartBytes,
            'bytes',
          ),
        ]),
    ...(pieces.resumeContextBytes === undefined
      ? []
      : [
          line(
            `${pieces.host}/resume-context`,
            pieces.resumeContextBytes,
            STANDING_COST_BUDGETS.codexResumeContextBytes,
            'bytes',
            'per-prompt preload cap',
          ),
        ]),
    ...EffectArray.flatMap(pieces.profiles, profile => profileLines(pieces.host, profile)),
  ]);
}

export function formatStandingCostLine(entry: StandingCostLine): string {
  return `${entry.ok ? 'ok  ' : 'FAIL'} ${entry.piece} ${entry.measured}/${entry.budget} ${entry.unit}${
    entry.detail ? ` (${entry.detail})` : ''
  }`;
}

const repeat = (text: string, count: number) => EffectString.repeat(count)(text);

/**
 * Worst-case SessionStart inputs, composed by the production function before its final byte guard: the update banner
 * with oversized versions, then the queue with an oversized project, the longest titles, and addresses of many
 * lengths. Claude prints the output with a console newline; Cursor injects it as `additional_context`.
 */
export function worstCaseSessionStartOutputs(): {readonly claude: string; readonly cursor: string} {
  const banner = renderSessionStartUpdateBanner(repeat('9', 80), repeat('9', 80));
  const outputs = EffectArray.map(EffectArray.range(1, 60), step => {
    const pointers = EffectArray.map(EffectArray.range(1, 6), index => ({
      kind: 'handoff' as const,
      title: repeat('é', 40),
      uri: `threadnote://user/me/memories/handoffs/active/${index}/${repeat('x', step * 10)}.md`,
    }));
    return composeSessionStartOutput({
      banner,
      queue: renderSessionStartMemoryQueue({pointers, project: repeat('p', 200), available: 9_999}, 'me'),
    });
  });
  const largest = EffectArray.reduce(outputs, '', (current, output) =>
    encodedMcpBytes(output) > encodedMcpBytes(current) ? output : current,
  );
  return {claude: `${largest}\n`, cursor: largest};
}

const PLACEHOLDER_RUNTIME_CONFIG = {
  account: 'standing-cost',
  agentContextHome: '/standing-cost',
  agentId: 'standing-cost',
  manifestPath: '/standing-cost/manifest.yaml',
  user: 'standing-cost',
} as const;

/** The default toolset as `tools/list` advertises it, registered into an in-memory registry without a server. */
export function defaultToolsetTools(activationPending = false): readonly AdvertisedMcpTool[] {
  const registry = new EffectMcpServerAdapter('threadnote-standing-cost', '0.0.0', '');
  registerTools(
    registry,
    PLACEHOLDER_RUNTIME_CONFIG,
    DEFAULT_MCP_TOOLSET,
    {heartbeatMilliseconds: MCP_PROGRESS_HEARTBEAT_MILLISECONDS},
    activationPending,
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
  const devSkillsInventory = yield* decode(yield* read('config', 'dev-skills.json'), parseDevSkillsInventory);
  const devSkills = yield* skills(
    ['config'],
    EffectArray.map(devSkillsInventory.skills, skill => skill.id),
  );
  // `--dev-skills` also selects the `core` toolset; this phase budgets only the default `coding` toolset.
  const withDevSkills = (profile: string, base: readonly StandingCostSkill[]): StandingCostProfile => ({
    profile: `${profile}+dev-skills`,
    skills: [...base, ...devSkills],
  });
  const defaultSkills = yield* skills(['config'], AGENT_SKILLS);
  const defaultProfile: StandingCostProfile = {
    // The largest form: the code graph is on.
    instructionBlock: yield* agentInstructions({}, path.join(root, 'config')),
    profile: 'default',
    serverInstructions: mcpServerInstructions(DEFAULT_MCP_TOOLSET),
    skills: defaultSkills,
  };
  const codexCloudRoot = ['config', 'agent-profiles', 'codex-cloud-personal'] as const;
  const cursorCloudRoot = ['config', 'agent-profiles', 'cursor-cloud-personal'] as const;
  const codexCloudSkills = [
    ...(yield* skills(codexCloudRoot, CODEX_CLOUD_PERSONAL_AGENT_SKILLS)),
    {description: frontmatterDescription(yield* read(...codexCloudRoot, 'start-skill.md')), name: 'threadnote-start'},
  ];
  // Personal Codex Cloud uses the CLI, so it installs no MCP server instructions.
  const codexCloud: StandingCostProfile = {
    instructionBlock: yield* agentInstructions({}, path.join(root, ...codexCloudRoot)),
    profile: 'codex-cloud-personal',
    skills: codexCloudSkills,
  };
  const cursorCloudSkills = yield* skills(cursorCloudRoot, CURSOR_CLOUD_PERSONAL_AGENT_SKILLS);
  const cursorCloud: StandingCostProfile = {
    instructionBlock: yield* read(...cursorCloudRoot, 'agent-instructions.md'),
    profile: 'cursor-cloud-personal',
    serverInstructions: mcpServerInstructions('cursor-cloud-personal'),
    skills: cursorCloudSkills,
  };
  const desktopDevSkills = withDevSkills('default', defaultSkills);
  const tools = defaultToolsetTools();
  const activationPendingTools = defaultToolsetTools(true);
  const sessionStart = worstCaseSessionStartOutputs();
  return [
    {host: 'claude', profiles: [defaultProfile, desktopDevSkills], sessionStart: sessionStart.claude, tools},
    {
      activationPendingTools,
      host: 'codex',
      profiles: [defaultProfile, desktopDevSkills, codexCloud, withDevSkills('codex-cloud-personal', codexCloudSkills)],
      resumeContextBytes: CODEX_RESUME_ADDITIONAL_CONTEXT_LIMIT * AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN,
      tools,
    },
    {
      activationPendingTools,
      host: 'cursor',
      profiles: [
        defaultProfile,
        desktopDevSkills,
        cursorCloud,
        withDevSkills('cursor-cloud-personal', cursorCloudSkills),
      ],
      sessionStart: sessionStart.cursor,
      tools,
    },
  ] as const satisfies readonly StandingCostHostPieces[];
});
