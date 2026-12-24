/**
 * Plain wording for the notes in packages/integrations/src/catalog.json, which the CLI also prints. The keys are the
 * exact texts of the catalog. After a change of such a text in the catalog, a test fails until its key here changes too.
 * A new note without a key appears on the website with its catalog text.
 */
export const plainCatalogText: ReadonlyMap<string, string> = new Map([
  // How the setup was checked
  [
    'Threadnote 5 setup, MCP lifecycle, and managed UserPromptSubmit resume hook are covered by focused fixtures; run threadnote doctor after restarting the host.',
    'Automatic tests cover the setup. To check your own setup, restart Codex and run `threadnote doctor`.',
  ],
  [
    'Run cloud codex start --cwd <absolute-checkout> and verify --cwd <absolute-checkout> --json in a fresh task; confirm three skills load, query the local structural graph, and recall/read a durable write from a second fresh task.',
    'To check your setup, run `threadnote cloud codex verify --cwd <repository>` in a new task. Then save a note, and read it from a second new task.',
  ],
  [
    'Managed setup is covered by focused integration fixtures; run threadnote doctor after restarting the host.',
    'Automatic tests cover the setup. To check your own setup, restart the agent and run `threadnote doctor`.',
  ],
  ['Research only; installation not verified.', 'We read the documentation of the agent. We did not test it.'],
  [
    'Documented JSON contract; isolated adapter fixtures; live host smoke pending.',
    'Automatic tests cover the settings files. We did not test the setup in the real app.',
  ],
  [
    'Official flat-schema contract; isolated lifecycle and JSONC fixtures cover installation, repair, disablement, and removal.',
    'Automatic tests cover installation, repair and removal.',
  ],
  [
    'Zeno 1.0.10 installed application source inspected; isolated legacy/native-schema lifecycle tests. Live desktop verification recorded in the implementation handoff.',
    'We checked the setup in Zeno 1.0.10, and automatic tests cover the settings files.',
  ],
  [
    'Official documentation checked 2026-09-17; local adapter conformance fixtures verify filesystem behavior. Host application execution is not verified.',
    'Automatic tests cover the settings files. We did not test the setup in the real app.',
  ],
  [
    'Official shared ~/.agents/mcp.json contract and upstream loader; isolated adapter fixtures cover install, repair, disablement, and removal. Live Freebuff smoke pending.',
    'Automatic tests cover installation, repair and removal. We did not test the setup in the real app.',
  ],
  // Limits
  [
    'Requires a published environment, a configured Start skill, and private Git clone/push access.',
    'You need a published Codex environment with a Start skill, and access to a private Git repository for the notes.',
  ],
  [
    'Only local fixtures have been verified; a real published-environment cross-task smoke remains required.',
    'We tested this only on a local computer, not in a published Codex environment.',
  ],
  [
    'Compatibility installer uses VS Code MCP and Copilot CLI instruction/skill roots; lifecycle hooks are not installed.',
    'Threadnote uses the MCP settings of VS Code, and the instruction and skill folders of Copilot CLI.',
  ],
  [
    'OMP_PROFILE takes precedence over PI_PROFILE; receipts retain the resolved agent root.',
    'If you set both `OMP_PROFILE` and `PI_PROFILE`, Threadnote uses `OMP_PROFILE`.',
  ],
  [
    'MCP is registered externally in the Cloud Dashboard; use the existing Cursor Cloud setup flow.',
    'You add the connection in the dashboard of the cloud product. Follow [the setup for personal cloud agents](/docs/personal-cursor-cloud/).',
  ],
  ['Dedicated CLI MCP and hook adapter awaits conformance fixtures.', 'There is no setup command for Copilot CLI yet.'],
  [
    'Settings, GEMINI.md and native skills are managed. Lifecycle hooks and separate server-enablement state require host verification; policy overrides can disable MCP.',
    'Threadnote changes the settings, `GEMINI.md` and the skills. A policy of your organization can turn off MCP.',
  ],
  [
    'Personal user scope only. Existing configuration must be strict JSON; commented or malformed configuration is refused without changes.',
    'If your settings file has comments or is not valid JSON, Threadnote stops and changes nothing.',
  ],
  [
    'Settings, QWEN.md and native skills are managed. Lifecycle hooks are not installed; allowed/excluded server policies are preserved.',
    'Threadnote changes the settings, `QWEN.md` and the skills. It keeps your lists of allowed and excluded servers.',
  ],
  [
    'Uses the documented mcp.<name> schema with type local, command arrays, and environment. The separate opencode-v2 surface remains catalog only.',
    'This setup is for the current OpenCode settings format. OpenCode v2 has its own [page](/docs/agent-opencode-v2/).',
  ],
  [
    'User root honors OPENCODE_CONFIG_DIR and XDG_CONFIG_HOME; project setup writes opencode.json, AGENTS.md, and .opencode/skills. Existing opencode.jsonc takes precedence and is edited with comments preserved.',
    'Threadnote uses `OPENCODE_CONFIG_DIR` and `XDG_CONFIG_HOME` if you set them. In a project, it writes `opencode.json`, `AGENTS.md` and `.opencode/skills`. If you have an `opencode.jsonc`, it changes that file and keeps your comments.',
  ],
  [
    'Restart the host after installation. Custom OPENCODE_CONFIG paths, inline configuration, project overrides, and tool or skill permission policies can override the managed configuration.',
    'Your own OpenCode settings and permissions can override the settings from Threadnote.',
  ],
  [
    'Zeno Desktop uses an isolated configuration root; select zeno-desktop (alias zeno) for the macOS app.',
    'For the Zeno app on macOS, use the [setup for Zeno](/docs/agent-zeno-desktop/).',
  ],
  [
    'Zeno 1.0.10 on macOS uses ~/Library/Application Support/ai.zeno.desktop/config/opencode, independently of the standard OpenCode root. OPENCODE_CONFIG_DIR overrides that location.',
    'Zeno keeps its settings in `~/Library/Application Support/ai.zeno.desktop/config/opencode`, not in the OpenCode folder. You can set another folder with `OPENCODE_CONFIG_DIR`.',
  ],
  [
    'Existing opencode.jsonc takes precedence over opencode.json. Threadnote preserves comments and selects the flat legacy mcp schema or native mcp.servers schema according to the document format.',
    'If you have an `opencode.jsonc`, Threadnote changes that file and keeps your comments.',
  ],
  [
    'Global AGENTS.md and native skills are installed in the same root. Restart Zeno after installation. Project configuration, inline overrides, and host permission policies can still override global setup.',
    'The settings of a project and your permissions in Zeno can override the settings from Threadnote.',
  ],
  [
    'Zeno can expose MCP tools through its lazy mcp dispatcher. Use action describe or call with the listed tool name when direct server tools are not visible. Lifecycle hooks are not installed.',
    'If Zeno does not list the Threadnote tools directly, the agent can call them through the tool `mcp` of Zeno.',
  ],
  [
    'Only the stable macOS application root is managed; beta and development application IDs are not covered.',
    'The setup works for the stable version of Zeno, not for beta versions.',
  ],
  [
    'Catalog only: this separate v2 schema is not managed. For the documented flat OpenCode configuration select opencode; for Zeno Desktop select zeno-desktop.',
    'Threadnote cannot write the settings format of OpenCode v2 yet. For the current format, use [OpenCode](/docs/agent-opencode/).',
  ],
  [
    'User settings and shared instructions/skills are managed. Plugin hooks are not installed; Amp exposes no pre-compaction event.',
    'Threadnote changes the user settings, the shared instructions and the shared skills.',
  ],
  [
    'User MCP, instructions and native skills are managed. Lifecycle hooks are not installed.',
    'Threadnote changes the MCP settings, the instructions and the skills of your user account.',
  ],
  [
    'Catalog only: MCP CLI management, guidelines and hook enablement need host fixtures.',
    'There is no setup command for this agent yet.',
  ],
  [
    'Catalog only: YAML extension configuration and Open Plugins require verified fixtures. No pre-compaction event.',
    'There is no setup command for this agent yet.',
  ],
  [
    'Global MCP uses ~/.cline/data/settings/cline_mcp_settings.json; CLINE_DATA_DIR replaces ~/.cline/data for MCP state while rules and skills remain under ~/.cline. Project MCP and lifecycle hooks are not managed.',
    'Threadnote changes `~/.cline/data/settings/cline_mcp_settings.json`. If you set `CLINE_DATA_DIR`, it uses that folder in place of `~/.cline/data`. Rules and skills stay in `~/.cline`.',
  ],
  [
    'Repair and removal retain the recorded roots and exact paths.',
    'Repair and removal change only the files that Threadnote wrote at installation.',
  ],
  [
    'Uses ~/.kiro or .kiro with settings/mcp.json, steering and skills. KIRO_HOME replaces the global ~/.kiro root. Amazon Q is a migration source.',
    'Threadnote uses the folder `~/.kiro`, or `.kiro` in a project. If you set `KIRO_HOME`, it uses that folder in place of `~/.kiro`.',
  ],
  [
    'One recorded installation per surface; repair and removal retain the recorded scope, cwd, root and exact paths.',
    'Threadnote remembers one installation of this agent. Repair and removal change only that installation.',
  ],
  [
    'Requires Devin 3000.3 or later. User config follows XDG on Unix and APPDATA on Windows; project/local use .devin/mcp_config[.local].json. Local scope applies to MCP; rules and skills are project artifacts. Higher-precedence policies require host verification.',
    'You need Devin 3000.3 or later. In a project, Threadnote writes `.devin/mcp_config.json`, or `.devin/mcp_config.local.json` for a setup that is only for you.',
  ],
  [
    'Uses ~/.junie or .junie with mcp/mcp.json, AGENTS.md and native skills. Lifecycle hooks are not installed.',
    'Threadnote uses the folder `~/.junie`, or `.junie` in a project.',
  ],
  [
    'Native Zed settings context_servers only, with comment-preserving JSONC. Global AGENTS.md and shared ~/.agents/skills. External ACP agents own their configuration.',
    'This setup is for the agent that is part of Zed. Threadnote keeps the comments in your Zed settings. Set up other agents that run inside Zed separately.',
  ],
  [
    'Project MCP, rules and skills under .roo in the current directory. Global extension storage remains unmanaged because its paths depend on platform and version.',
    'Threadnote writes to `.roo` in the current folder. It has no setup for all projects at one time.',
  ],
  [
    'Dedicated .continue/mcpServers/threadnote.json plus .continue/rules/threadnote.md. Shared user YAML is not edited.',
    'Threadnote writes `.continue/mcpServers/threadnote.json` and `.continue/rules/threadnote.md`. It does not change your user settings.',
  ],
  [
    'Documented CLI v1.2.0 MCP at ~/.gemini/config/mcp_config.json, shared with the IDE through consumer receipts. Skills are flat Markdown files in ~/.gemini/antigravity-cli/skills. Plugins and project scope are not managed.',
    'Antigravity CLI and Antigravity IDE share the file `~/.gemini/config/mcp_config.json`. The skills are in `~/.gemini/antigravity-cli/skills`.',
  ],
  [
    'Documented Antigravity 2.0 v2.14.0 MCP at ~/.gemini/config/mcp_config.json, shared with the CLI through consumer receipts. Rules use ~/.gemini/GEMINI.md; skills use ~/.gemini/config/skills. Project scope and IDE extensions are not managed.',
    'Antigravity IDE and Antigravity CLI share the file `~/.gemini/config/mcp_config.json`. The rules are in `~/.gemini/GEMINI.md`, and the skills are in `~/.gemini/config/skills`.',
  ],
  [
    'Uses ~/.config/kilo/kilo.jsonc with comment-preserving edits, top-level mcp and local command arrays. Skills use ~/.kilo/skills. Project config variants and plugins are not managed.',
    'Threadnote changes `~/.config/kilo/kilo.jsonc` and keeps your comments. The skills are in `~/.kilo/skills`.',
  ],
  [
    'No native MCP host; use the Threadnote CLI and explicit conventions.',
    'Aider cannot connect to MCP servers. You can run `threadnote` commands yourself and give the result to Aider.',
  ],
  [
    'Managed migration compatibility for legacy Cascade at ~/.codeium/windsurf/mcp_config.json, global rules and skills. Prefer current Devin Local for new installations.',
    'This setup is for the old Windsurf Cascade. For a new installation, use [Devin](/docs/agent-devin-local/).',
  ],
  [
    'Migration source only; use Kiro for new installations.',
    'Amazon Q CLI is an old product. For a new installation, use [Kiro](/docs/agent-kiro-cli/).',
  ],
  [
    'User scope writes ~/.agents/mcp.json, which the Freebuff CLI trusts and reads from every directory. Freebuff Desktop reads the shared ~/.agents/mcp.json and requires approval under Integrations → Custom before the server runs.',
    'Threadnote writes `~/.agents/mcp.json`. The Freebuff CLI uses it in each folder.',
  ],
  [
    "Project scope writes .agents/mcp.json. The Freebuff CLI asks before trusting a project's .agents directory; use --trust-agents for non-interactive runs.",
    'In a project, Threadnote writes `.agents/mcp.json`. The Freebuff CLI asks before it uses that folder. For a run without questions, start it with `--trust-agents`.',
  ],
  [
    'No global instruction file is managed; Freebuff reads repository AGENTS.md with CLAUDE.md as fallback. Skills install to .agents/skills for the CLI and project.',
    'Freebuff has no instruction file for all projects. It reads `AGENTS.md` in the repository, or `CLAUDE.md` if there is no `AGENTS.md`.',
  ],
  [
    'Freebuff Desktop restricts inherited environment variables and keeps its own approvals in ~/.freebuff/mcp.json. Restart Freebuff after installation.',
    'Freebuff Desktop keeps its approvals in `~/.freebuff/mcp.json`, and gives Threadnote only some environment variables.',
  ],
  // Setup steps that are not a command
  [
    'Use the installed threadnote-start-skill.md as the Start skill and publish the environment.',
    'Use the file `threadnote-start-skill.md` as the Start skill, and publish the environment.',
  ],
  [
    'From the repository directory, run threadnote agents install opencode --scope project --apply for project setup.',
    'To set up only one project, add `--scope project` and run the command in the repository.',
  ],
  [
    'Use threadnote agents status and Zeno’s MCP status panel to verify the connection.',
    'To check the connection, run `threadnote agents status` or open the MCP status in Zeno.',
  ],
  [
    'Approve the Threadnote server in Freebuff Desktop under Integrations → Custom, or run the CLI with --trust-agents for a project-scoped server.',
    'In Freebuff Desktop, approve Threadnote in **Integrations → Custom**.',
  ],
]);

export function plainAgentText(catalogText: string): string {
  return plainCatalogText.get(catalogText) ?? catalogText;
}
