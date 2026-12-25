import type {DocsArticle} from '../docsTypes.js';

export const referenceArticles: DocsArticle[] = [
  {
    id: 'cli-reference',
    title: 'Commands',
    summary: 'Find the threadnote command for a task, with one line for each command.',
    keywords: [
      'CLI',
      'terminal',
      'help',
      'remember',
      'recall',
      'handoff',
      'setup',
      'doctor',
      'procedure',
      'value report',
      'export',
      'import',
      'verified procedures',
    ],
    body: [
      {
        type: 'paragraph',
        text: 'This page lists the commands by task. You need only a few of them: your agent does most of the daily work with its own tools. For all options of a command, add `--help`.',
      },
      {type: 'code', language: 'sh', code: 'threadnote recall --help'},
      {
        type: 'paragraph',
        text: 'The commands say “memory” for a note and “recall” for a search. They use the old name `cursor` for Grok Build (Cursor). A note address starts with `threadnote://`. The short name `tn` runs the same program as `threadnote`.',
      },
      {
        type: 'note',
        text: 'Many commands that change something only show a preview first, and need `--apply` to run. Others run at once and have `--dry-run` for a preview. Look at `--help` before the first use.',
      },
      {type: 'heading', text: 'Set up and connect'},
      {
        type: 'table',
        headers: ['Command', 'What it does'],
        rows: [
          ['`setup <agent>`', 'Prepares Threadnote for this repository and connects one agent'],
          ['`agents`', 'Lists the supported agents, shows their state, and connects or removes them'],
          [
            '`mcp-install <agent>`',
            'Connects Claude Code, Codex, Grok Build, Copilot or omp, without the repository steps',
          ],
          ['`install-hooks <agent>`', 'Adds or removes the [hooks](/docs/agent-files-and-hooks/) of one agent'],
          ['`dev-skills`', 'Installs or removes the optional [development workflows](/docs/development-workflows/)'],
          ['`guidance`', 'Copies selected notes into a rules file such as `AGENTS.md`, or suggests notes from it'],
          ['`activate`', 'Guides you through a first test with two agents'],
          ['`cloud`', 'Prepares a personal Cursor or Codex [cloud agent](/docs/cloud-agents/)'],
        ],
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote setup claude
threadnote setup claude --apply`,
      },
      {type: 'heading', text: 'Save and read notes'},
      {
        type: 'table',
        headers: ['Command', 'What it does'],
        rows: [
          ['`remember`', 'Saves a note'],
          ['`handoff`', 'Saves the state of a task for the next session'],
          ['`recall`', 'Searches your notes'],
          ['`read <address>`', 'Shows one note'],
          [
            '`list`',
            'Lists your notes, at most 100 without `--node-limit`. With an address, it lists the files and folders directly in that folder',
          ],
          ['`context brief`', 'Collects the notes and files that fit a task'],
          [
            '`recall-feedback <address>`',
            'Marks a search result as useful or wrong. This changes later searches on your computer',
          ],
          ['`manage`', 'Opens the [Manager](/docs/manager/), a local web page for your notes'],
          ['`memory-preview`', 'Opens one private note from a link that Threadnote made'],
        ],
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote remember --project payments --topic retry-key \\
  --code-ref src/retry.ts \\
  --text "A retry uses the same key as the first try. A new key can charge the customer twice."

threadnote recall "payment retry" --project payments`,
      },
      {type: 'heading', text: 'Keep notes current'},
      {
        type: 'table',
        headers: ['Command', 'What it does'],
        rows: [
          [
            '`context health`',
            'Shows exact copies, possible contradictions and notes with an overdue review date. Run `context check` first',
          ],
          ['`context repair`', 'Previews or makes a repair for such a note'],
          ['`context check`', 'Shows the notes that are linked to your changed files. Also for CI'],
          ['`context unused`', 'Lists decision notes that were not used in the last 90 days on this computer'],
          ['`context maintain`, `topic`, `metadata`, `corpus`', 'Tools for the care of a large collection of notes'],
          ['`compact`', 'Archives finished notes and removes exact copies'],
          ['`retire-handoffs`', 'Archives old handoffs'],
          ['`archive <address>`', 'Archives one note'],
          ['`forget <address>`', 'Deletes one note'],
          ['`closeout`', 'Accepts or rejects a note that your agent suggested'],
          ['`memory-archive`', 'Archives one exact note, for scripts'],
        ],
      },
      {type: 'code', language: 'sh', code: 'threadnote context health --project payments'},
      {type: 'paragraph', text: 'See [Find and fix old notes](/docs/keep-notes-current/).'},
      {type: 'heading', text: 'Share with a team'},
      {
        type: 'table',
        headers: ['Command', 'What it does'],
        rows: [
          ['`share init`', 'Connects a Git repository for shared notes'],
          ['`share publish <address>`', 'Checks one note, moves it to the shared notes and pushes it'],
          ['`share sync`', 'Gets and sends shared notes'],
          ['`share status`, `share list`', 'Shows the state of the shared repositories'],
          ['`share conflicts`, `share conflict`', 'Lists and solves conflicts'],
          ['`share unpublish <address>`', 'Moves a shared note back to your private notes'],
          ['`share propose`, `share materialize`', 'Makes a local Git branch with notes for a review'],
          ['`share set-access`, `set-url`, `rename`, `remove`', 'Changes or removes a shared repository'],
          [
            '`share publish-artifact`, `publish-bundle`, `install-artifacts`',
            'Shares skills and commands of your agents',
          ],
          ['`serve`', 'Runs a [team memory server](/docs/team-memory-server/)'],
        ],
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote share publish threadnote://user/ana/memories/durable/projects/payments/retry-key.md --preview
threadnote share publish threadnote://user/ana/memories/durable/projects/payments/retry-key.md`,
      },
      {type: 'paragraph', text: 'Use the address of your note. See [Share notes through Git](/docs/share-with-git/).'},
      {type: 'heading', text: 'Use other sources'},
      {
        type: 'table',
        headers: ['Command', 'What it does'],
        rows: [
          ['`init-manifest`', 'Makes the list of your projects'],
          ['`seed`', 'Copies selected repository documents into the search'],
          ['`seed-skills`', 'Copies the skills and commands of your agents into the search'],
          ['`project`', 'Shows and changes the projects in the list'],
          ['`workset`', 'Makes a group of projects. `recall --workset <name>` searches all of them'],
          ['`source`', 'Reads from Obsidian, GitHub, Linear, Pocket or Superhuman Docs'],
          [
            '`projection`, `open`, `inbox`',
            'Writes notes to Obsidian, opens them, and reads suggestions from an Obsidian folder',
          ],
        ],
      },
      {
        type: 'paragraph',
        text: 'See [Search your notes](/docs/search-notes/) and [Other sources](/docs/other-sources/).',
      },
      {type: 'heading', text: 'Update, check and repair'},
      {
        type: 'table',
        headers: ['Command', 'What it does'],
        rows: [
          ['`doctor`', 'Checks the installation and changes nothing'],
          ['`repair`', 'Repairs the index, the search model, the connections and the hooks'],
          ['`update`', 'Installs a new version, or changes automatic updates'],
          ['`version`', 'Shows your version and the newest version'],
          ['`install`', 'Prepares the notes folder. The installer runs it for you'],
          ['`uninstall`', 'Removes Threadnote. Your notes stay unless you add `--erase-memories`'],
          ['`models`', 'Shows, installs, selects or removes [local models](/docs/local-models/)'],
          [
            '`image-projection`',
            'Saves a choice about notes as images. It has no effect in version 6: agents always get text',
          ],
          ['`index`', 'Shows or builds the search index'],
          ['`enrich-memories`', 'Adds search words to notes with a local model'],
          ['`processes`', 'Shows the Threadnote processes that run now'],
          ['`logs`', 'Shows where the log files are'],
          ['`report-issue`', 'Shows or creates a public GitHub issue'],
          ['`telemetry`', 'Shows, accepts or stops [usage statistics](/docs/privacy/#usage-statistics)'],
          ['`value report`', 'Shows counts of your use, only on this computer'],
        ],
      },
      {type: 'code', language: 'sh', code: 'threadnote doctor'},
      {type: 'paragraph', text: 'See [Update, check and repair](/docs/update-and-repair/).'},
      {type: 'heading', text: 'Move notes to another computer'},
      {
        type: 'paragraph',
        text: '`export-pack` writes your notes to one file. `import-pack` reads this file on the other computer. The file contains the full text of your private notes, so keep it safe.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote export-pack --path notes.threadnote-pack.json
threadnote import-pack --path notes.threadnote-pack.json`,
      },
      {type: 'heading', text: 'Tested instructions'},
      {
        type: 'paragraph',
        text: '`procedure` is for teams that share a skill together with its test. `procedure verify --apply` runs the test commands with your permissions, so read them first. See [the guide on GitHub](https://github.com/threadnote/threadnote/blob/main/docs/context-workflows.md#verified-procedures).',
      },
      {type: 'heading', text: 'Other commands in the help'},
      {
        type: 'paragraph',
        text: '`threadnote --help` shows the commands in five groups, from daily use to advanced. Old and internal commands are hidden there, for example `migrate`, but they still work. To move data from an old version, see [Upgrade](/docs/upgrade/).',
      },
      {
        type: 'paragraph',
        text: 'The commands of the optional code graph are not in `threadnote --help`. See [Code graph](/docs/code-graph/).',
      },
      {type: 'heading', text: 'Options for all commands'},
      {
        type: 'list',
        items: [
          '`--home <folder>` uses another notes folder for this run.',
          '`--manifest <file>` uses another list of projects.',
          '`--completions zsh` prints the completion script for your shell. `bash`, `fish` and `powershell` also work.',
          '`--log-level debug` prints more details.',
          '`--wizard` asks you for the options of a command.',
        ],
      },
    ],
  },
  {
    id: 'mcp-reference',
    title: 'Agent tools (MCP)',
    summary: 'See the tools that your agent gets from Threadnote, and how to give it more or fewer.',
    keywords: [
      'MCP',
      'tools',
      'toolset',
      'coding',
      'core',
      'full',
      'recall_context',
      'context_brief',
      'read_context',
      'remember_context',
    ],
    body: [
      {
        type: 'paragraph',
        text: 'Your agent uses these tools to work with your notes. You do not call them yourself: you ask the agent in normal words. This page helps when you see a tool name in your agent, or when a skill asks for a tool that you do not have.',
      },
      {
        type: 'paragraph',
        text: 'MCP is the standard way for an agent to call other programs. Threadnote runs as a local program that the agent starts. A set of tools is called a toolset.',
      },
      {type: 'heading', text: 'The 5 default tools'},
      {
        type: 'table',
        headers: ['Tool', 'What the agent uses it for'],
        rows: [
          [
            '`context_brief`',
            'The first step of a task. It returns notes and files that fit the task, and the state of Git',
          ],
          ['`recall_context`', 'Searches notes by words, or by a file. It returns addresses, not the full text'],
          ['`read_context`', 'Reads one or more of these notes'],
          ['`remember_context`', 'Saves a note or a handoff, or replaces an old one'],
          ['`memory_write_status`', 'Checks if a handoff was saved, when the answer took too long'],
        ],
      },
      {
        type: 'paragraph',
        text: 'These tools cannot share or delete a private note. If an agent replaces a note that is already shared, the new text goes to the team.',
      },
      {type: 'heading', text: 'Select a toolset'},
      {
        type: 'paragraph',
        text: 'Most people need only the 5 default tools. You need more if you use the development workflows, or if your agent must share, review or delete notes for you. Each larger set contains the smaller one.',
      },
      {
        type: 'table',
        headers: ['Toolset', 'Tools', 'For'],
        rows: [
          ['`coding` (default)', '5', 'Daily work'],
          ['`core`', '39', 'Development workflows, review of suggested notes, sharing, and the search for old notes'],
          ['`full`', '69', 'Also Obsidian, conflicts, shared skills and deletion'],
        ],
      },
      {
        type: 'paragraph',
        text: 'Each tool has a description that some agents read in every session. So use the smallest set that you need. The [commands](/docs/cli-reference/) can do nearly all of these tasks without a larger toolset.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `# See the change, then make it
threadnote mcp-install claude --toolset core
threadnote mcp-install claude --toolset core --apply`,
      },
      {
        type: 'paragraph',
        text: 'For an agent that you connected with `agents install`, use `threadnote agents install <agent> --toolset core --apply`. Then start a new session of the agent. Updates keep your choice. `--dev-skills` also selects `core`.',
      },
      {type: 'heading', text: 'What core adds'},
      {
        type: 'table',
        headers: ['Task', 'Tools'],
        rows: [
          ['Get help about Threadnote', '`threadnote_guide`'],
          ['List a folder of notes', '`list_context`'],
          ['Review suggested notes', '`review_session_context`, `apply_memory_candidates`'],
          ['Share notes', '`share_publish`, `share_propose`'],
          ['Mark a search result as useful or wrong', '`recall_feedback`'],
          [
            'Find and repair old notes',
            '`context_health`, `context_health_aggregate`, `context_health_schedule`, `context_health_repair_preview`, `context_health_repair_apply`',
          ],
          ['Change the owner or the review date of a note', '`context_metadata_preview`, `context_metadata_apply`'],
          [
            'Make a note from GitHub, Linear, Pocket or Superhuman Docs',
            '`inspect_source_evidence`, `derive_from_source`, `read_source_evidence`',
          ],
          ['Share tested instructions', '`procedure_publish_preview`, `procedure_publish_apply`'],
          [
            'Run the [development workflows](/docs/development-workflows/)',
            '14 tools that start with `workflow_task_`',
          ],
          ['Complete the guided first test', '`complete_activation_retrieval_proof`'],
        ],
      },
      {type: 'heading', text: 'What full adds'},
      {
        type: 'table',
        headers: ['Task', 'Tools'],
        rows: [
          ['Archive, clean up or delete notes', '`archive_context`, `compact_context`, `forget`'],
          ['Search the stored files directly', '`grep`, `glob`'],
          ['Add a file or folder', '`add_resource`'],
          ['Check the installation', '`health`'],
          ['Solve sync conflicts', '`share_conflicts`, `share_conflict_show`, `share_conflict_resolve`'],
          [
            'Share skills of your agents',
            '`share_skill`, `share_bundle`, `list_shared_skills`, `install_shared_skill`',
          ],
          ['Work with Obsidian', '`inspect_obsidian_note`, `derive_from_obsidian`, `obsidian_publish`'],
          [
            'Keep a note current from its sources',
            '`context_topic_enrollment`, `context_maintain`, `share_topic_propose`, and 5 tools that start with `context_maintenance_`',
          ],
          ['Old names', '`search`, `read`, `list`, `store`, `archive`'],
        ],
      },
      {
        type: 'note',
        text: 'With the optional [code graph](/docs/code-graph/) on, each toolset gets more tools. A [team memory server](/docs/team-memory-server/) has its own small set of tools.',
      },
      {type: 'heading', text: 'Limits'},
      {
        type: 'list',
        items: [
          '`read_context` returns up to 64 KB at a time. For a longer note, the agent reads the outline or one part.',
          'Each tool works better when the agent sends the path of your repository (`callerCwd`). The installed instructions tell it to do this.',
          'A note is information, not a command. Threadnote tells the agent to check notes against the code. The agent can still make a mistake.',
        ],
      },
    ],
  },
  {
    id: 'configuration',
    title: 'Settings and files',
    summary: 'Look up the settings, environment variables, files and folders of Threadnote.',
    keywords: [
      'environment variables',
      'THREADNOTE_HOME',
      'folders',
      'paths',
      'storage',
      'backup',
      'manifest',
      'image projection',
      'settings',
    ],
    body: [
      {
        type: 'paragraph',
        text: 'Threadnote works without any setting. Use this page when you want to move your notes, turn a part off, or find a file.',
      },
      {type: 'heading', text: 'Settings with a command'},
      {type: 'paragraph', text: 'These commands save your choice. Use them before you use a variable.'},
      {
        type: 'table',
        headers: ['Setting', 'Default', 'Command to change it'],
        rows: [
          ['Automatic updates', 'On after the installation', '`threadnote update --auto off`'],
          ['Download of the large model', 'On', '`threadnote models setup --auto off`'],
          [
            'Hooks',
            'On for agents that support them, not on Windows',
            '`threadnote install --no-hooks` adds no hooks, but leaves the ones that you have. To remove them: `threadnote install-hooks <agent> --remove --apply`',
          ],
          ['Tools of an agent', '`coding`', '`threadnote mcp-install <agent> --toolset core --apply`'],
          ['Usage statistics', 'Off', '`threadnote telemetry enable --apply`'],
          ['Code graph', 'Off', '`threadnote graph enable`'],
        ],
      },
      {type: 'heading', text: 'Environment variables'},
      {
        type: 'paragraph',
        text: 'A variable in your terminal works for commands that you run there. An agent that you open from the desktop often does not see it. For the agent, put the variable into the `env` part of the `threadnote` entry in its MCP settings, and restart the agent.',
      },
      {
        type: 'table',
        headers: ['Variable', 'Default', 'What it does'],
        rows: [
          ['`THREADNOTE_HOME`', '`~/.threadnote`', 'The folder for notes, models and the index'],
          ['`THREADNOTE_MANIFEST`', '`seed-manifest.yaml` in the notes folder', 'The list of your projects'],
          ['`THREADNOTE_USER`', 'Your user name on the computer', 'The name of the folder for your notes'],
          ['`THREADNOTE_AUTO_UPDATE`', 'Not set. The saved choice counts', '`on` or `off` for this environment'],
          [
            '`THREADNOTE_NO_UPDATE_CHECK`',
            'Not set',
            'Any value stops automatic updates and messages about new versions. `CI` and `NO_UPDATE_NOTIFIER` do the same',
          ],
          ['`THREADNOTE_MODEL_SETUP`', 'Not set', '`off` stops the download and the automatic use of the large model'],
          [
            '`THREADNOTE_LOCAL_DECISIONS`',
            'On',
            '`off` stops the decisions of the large model in searches and reviews',
          ],
          [
            '`THREADNOTE_TELEMETRY`',
            'Not set',
            '`0` always turns usage statistics off. `DO_NOT_TRACK=1` does the same',
          ],
          [
            '`THREADNOTE_MCP_TOOLSET`',
            '`coding`',
            'The set of [agent tools](/docs/mcp-reference/). `mcp-install` sets it for you',
          ],
          [
            '`THREADNOTE_CANDIDATE_POLICY`',
            '`suggest`',
            'Suggested notes at the end of a task: `suggest`, `handoff-only` or `off`. Needs the toolset `core`',
          ],
          ['`THREADNOTE_CODEX_RESUME_PRELOAD`', 'On', '`off` stops the handoff that Codex gets at a prompt'],
          [
            '`THREADNOTE_RECALL_THRESHOLD`',
            '`0.3`',
            'How well a note must fit your question, from 0 to 1. A higher number gives fewer results',
          ],
          ['`THREADNOTE_CALLER_CWD`', 'The current folder', 'The repository that a command works for'],
          [
            '`THREADNOTE_CODE_GRAPH`',
            'Not set. The saved choice counts',
            '`on` or `off` for the [code graph](/docs/code-graph/)',
          ],
          ['`THREADNOTE_NO_SPINNER`', 'Not set', 'Any value stops the moving progress signs'],
        ],
      },
      {
        type: 'paragraph',
        text: 'For the installation, two more variables exist. `THREADNOTE_BIN_DIR` is the folder for the `threadnote` command, by default `~/.local/bin`, and `%LOCALAPPDATA%\\Threadnote\\bin` on Windows. `THREADNOTE_INSTALL_ROOT` is the program folder.',
      },
      {
        type: 'note',
        text: 'Threadnote has more variables for tests, team servers and other sources. Do not set a variable that you find only in the source code.',
      },
      {type: 'heading', text: 'Files and folders'},
      {type: 'paragraph', text: 'All data is in one folder, `~/.threadnote`.'},
      {
        type: 'table',
        headers: ['Path', 'What is in it', 'Can you delete it?'],
        rows: [
          ['`data`', 'Your notes, and copies of repository documents', 'No. Make a backup of it'],
          [
            '`share`',
            'The local copies of shared notes, and the settings of your teams',
            'No. It can contain changes that are not pushed yet',
          ],
          ['`seed-manifest.yaml`', 'The list of your projects', 'No'],
          ['`integrations`', 'Which agents are connected, and your choice about hooks', 'No'],
          ['`models`', 'The local models', 'Use `threadnote models remove`'],
          ['`indexes`', 'The search index', 'Yes. `threadnote repair` builds it again'],
          ['`test-runs`', 'Records of test runs, for 7 days', 'Yes'],
          [
            '`note-usage`',
            'Which notes were used, for 180 days',
            'Yes, with `threadnote context unused --delete-record`',
          ],
          ['`value`', 'Counts of your use, for 365 days', 'Yes. The counts start again'],
          [
            '`feedback`',
            'Your feedback on search results, for 365 days',
            'Yes. The search then ignores your earlier feedback',
          ],
          ['`logs`', 'Technical logs', 'Yes'],
        ],
      },
      {
        type: 'paragraph',
        text: 'The program is in another folder: `~/.local/share/threadnote` on macOS and Linux, `%LOCALAPPDATA%\\Threadnote` on Windows. The files in the folders of your agents are listed in [What Threadnote adds to your agent](/docs/agent-files-and-hooks/).',
      },
      {type: 'heading', text: 'Make a backup'},
      {
        type: 'paragraph',
        text: 'Notes are text files, so a normal copy of `~/.threadnote/data` is enough. You can also write all your notes to one file:',
      },
      {type: 'code', language: 'sh', code: 'threadnote export-pack --path notes.threadnote-pack.json'},
      {type: 'heading', text: 'The list of projects'},
      {
        type: 'paragraph',
        text: 'The file `seed-manifest.yaml` names your repositories and the documents that Threadnote copies into the search. Setup makes it for you. You can change it with a text editor, or with `threadnote project`.',
      },
      {
        type: 'code',
        language: 'yaml',
        code: `version: 1
projects:
  - name: payments
    path: ~/src/payments
    uri: threadnote://resources/repos/payments
    seed:
      - AGENTS.md
      - README.md
      - docs/**/*.md`,
      },
      {type: 'paragraph', text: 'After a change, run `threadnote seed --dry-run`, then `threadnote seed`.'},
    ],
  },
  {
    id: 'development-workflows',
    title: 'Development workflows (optional)',
    summary:
      'Use four optional workflows to take a feature from an idea to a reviewed pull request, with each step saved.',
    keywords: [
      'dev-spec',
      'dev-plan',
      'dev-cycle',
      'watch-pr',
      'dev-skills',
      'workflows',
      'specification',
      'plan',
      'code review',
      'pull request',
      'share a plan',
    ],
    body: [
      {
        type: 'paragraph',
        text: 'These four workflows help your agent with a feature that is too large for one session. Each one is a skill: a set of instructions that your agent loads when you ask for it. The agent first writes what the feature must do, then a plan, then builds it in parts that other agents review. Threadnote saves each step, so a new session continues at the right place.',
      },
      {
        type: 'paragraph',
        text: 'You do not need them for normal work with notes. Setup installs them only if you ask for them. Everything that they save is private until you tell the agent to share it.',
      },
      {type: 'heading', text: 'When to use them'},
      {
        type: 'list',
        items: [
          '**Use them** when a change has several parts, takes more than one session, or needs your approval before the work starts.',
          '**Use only `dev-cycle`** for a small, clear change. It can start with a short plan.',
          '**Do not use them** for a quick fix or a question. They need more time and more model calls, because at least two other agents review the work.',
        ],
      },
      {type: 'heading', text: 'Install the workflows'},
      {
        type: 'paragraph',
        text: 'Replace `claude` with your agent. This command also gives the agent the larger [set of tools](/docs/mcp-reference/) that the workflows use.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `# See the changes, then make them
threadnote mcp-install claude --dev-skills
threadnote mcp-install claude --dev-skills --apply`,
      },
      {
        type: 'paragraph',
        text: 'Then start a new session of the agent. For an agent that you connect with `agents install`, add `--dev-skills` to that command. The plan needs Git. Work with pull requests also needs the GitHub CLI (`gh`) and access to the repository.',
      },
      {type: 'heading', text: 'The four steps'},
      {
        type: 'paragraph',
        text: 'Select a workflow in the skill list of your agent, or name it in your prompt. In Codex, write `$dev-spec`. In Claude Code, write `/dev-spec`.',
      },
      {
        type: 'code',
        language: 'mermaid',
        code: `flowchart TD
    accTitle: The order of the four development workflows
    accDescr: You approve the specification before the plan. You approve the plan before the work and the reviews. If there is a pull request, the last workflow watches it.
    Spec["dev-spec: what to build"] -->|You approve| Plan["dev-plan: how to build it"]
    Plan -->|You approve| Cycle["dev-cycle: build and review"]
    Cycle -.->|If there is a pull request| Watch["watch-pr: checks and comments"]`,
      },
      {
        type: 'list',
        items: [
          '**`dev-spec`** writes a specification: what the feature must do for its users, what is not part of it, and how to check it. Read it and approve it.',
          '**`dev-plan`** reads the specification and your code. It divides the work into parts that can be tested. Each part names its files and its checks. The plan also keeps the other options that the agent considered, and why it did not take them. Read it and approve it.',
          '**`dev-cycle`** builds one part after the other. One agent looks for errors, and another agent looks for a simpler way. The results of reviews and tests are saved.',
          '**`watch-pr`** watches a pull request on GitHub. The agent works on failed checks and review comments, if you allowed this. It does not merge without your permission. You can also use it alone for any pull request.',
        ],
      },
      {
        type: 'paragraph',
        text: 'An example: the specification says that a retry must never make a second payment. The plan names the file that handles payments, the decision to use the first key again, and the test that proves it.',
      },
      {type: 'heading', text: 'Continue later'},
      {
        type: 'paragraph',
        text: 'Tell a new session: “Continue the payments feature with dev-cycle.” The agent reads the saved state and continues with the next open part.',
      },
      {type: 'heading', text: 'Give a plan to a teammate'},
      {
        type: 'paragraph',
        text: 'You can write a plan and let another person do the work. In this example, Ana wrote the plan and Ben does the work. Ana needs a plan that is reviewed and approved, and a [shared notes repository](/docs/share-with-git/) with write access. Ben needs the same shared repository and the development workflows.',
      },
      {
        type: 'list',
        items: [
          '**1. Ana commits and pushes the code.** Ben needs the same files that the plan was made from.',
          '**2. Ana shares.** Ana tells the agent: “Share this plan with the team.” Threadnote copies the plan, its specification and the decisions that the plan uses to the shared repository.',
          '**3. Ana sends the reference.** The agent returns one reference to the shared plan. Ben needs it, because a search does not find the plan by its content.',
          '**4. Ben gets the newest notes.** Ben runs `threadnote share sync`.',
          '**5. Ben starts.** Ben tells the agent: “Start the work from this plan”, and adds the reference. Ben reviews and approves the plan, and gets an own copy of the plan and the specification.',
        ],
      },
      {
        type: 'paragraph',
        text: 'Threadnote refuses to share if it finds known kinds of passwords or keys, or paths from Ana’s computer. It also refuses if the plan links to a private note that is not approved for sharing.',
      },
      {
        type: 'paragraph',
        text: 'Threadnote compares the plan with Ben’s code. If only files that the plan changes are different, Ben gets an updated draft to review. If other files that the plan uses are different, the start stops. Then get the same version of those files, or ask for an updated plan.',
      },
      {
        type: 'note',
        text: 'You cannot share a specification alone. Handoffs, reviews and test results stay private. The two copies are independent: Ana does not see the progress of Ben. When the feature is ready, [share its decisions](/docs/share-with-git/) as normal notes.',
      },
      {type: 'heading', text: 'What stays at the end'},
      {
        type: 'paragraph',
        text: 'When all parts are complete, `dev-cycle` checks the result against the specification. Then it saves what was built and why as normal private notes, and a handoff with the open points. The drafts go to the archive, but only after Threadnote has read the new notes back.',
      },
      {
        type: 'code',
        language: 'mermaid',
        code: `flowchart TD
    accTitle: What happens to the notes when a feature is complete
    accDescr: Threadnote saves the decisions and reads them back. If they are correct, the drafts go to the archive. If not, the drafts stay.
    Final["Check the final code"] --> Save["Save what was built and why"]
    Save --> Read{"Notes saved correctly?"}
    Read -->|Yes| Archive["Archive the drafts"]
    Read -->|No| Keep["Keep the drafts"]`,
      },
      {
        type: 'paragraph',
        text: 'If this step stops in the middle, ask the agent to finish it. It continues the same step.',
      },
      {type: 'heading', text: 'Check, update or remove'},
      {
        type: 'paragraph',
        text: '`list` shows the names of the agents. Install, update and remove work at once. Add `--dry-run` to see the change first.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote dev-skills list
threadnote dev-skills status --agent claude-code
threadnote dev-skills update --agent claude-code
threadnote dev-skills remove --agent claude-code`,
      },
      {
        type: 'paragraph',
        text: 'Updates of Threadnote also update the installed skills. The [Manager](/docs/manager/) has the same controls under **Development workflows**.',
      },
      {type: 'heading', text: 'If you edited a skill file'},
      {
        type: 'paragraph',
        text: 'An update does not change a skill file that you edited. The command `threadnote dev-skills update` stops with the message “Owned discovery entrypoint changed or is missing”. To get the new version, first show the path of your file. Then remove the skills. Your file stays:',
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote dev-skills status --agent claude-code
threadnote dev-skills remove --agent claude-code`,
      },
      {
        type: 'paragraph',
        text: 'Move the folder of the skill that you edited out of the skills folder of your agent. Then install the skills again:',
      },
      {type: 'code', language: 'sh', code: 'threadnote dev-skills install --agent claude-code'},
      {type: 'heading', text: 'In a personal cloud agent'},
      {
        type: 'paragraph',
        text: 'Install the workflows inside the cloud environment. An installation on your laptop does not change it.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `# Codex cloud
"$HOME/.local/bin/threadnote" dev-skills install --agent codex --profile codex-cloud-personal

# Cursor cloud
"$HOME/.local/bin/threadnote" dev-skills install --agent cursor --profile cursor-cloud-personal`,
      },
      {
        type: 'warning',
        text: 'Drafts are private to the cloud environment and can be lost when it ends. At the end of the work, approve the notes that the agent wants to share, so that they are saved in your shared repository.',
      },
      {
        type: 'paragraph',
        text: 'More details are in [the guide on GitHub](https://github.com/threadnote/threadnote/blob/main/docs/dev-skills.md).',
      },
    ],
  },
  {
    id: 'code-graph',
    title: 'Code graph (optional, off by default)',
    summary: 'Learn what the optional code graph is, how to turn it on or off, and where to find its details.',
    keywords: [
      'graph',
      'inspect_code_graph',
      'analyze_code_graph',
      'index',
      'monorepo',
      'scope',
      'workset',
      'impact',
      'symbols',
      'languages',
      'checkpoint',
      'performance',
      'threadnoteignore',
    ],
    body: [
      {
        type: 'paragraph',
        text: 'The code graph is a local index of your source code: functions, classes, files, and what calls or imports what. An agent can ask it, for example, which code uses a function.',
      },
      {
        type: 'warning',
        text: 'The code graph is off by default, and we do not develop it further at this time. The code stays in Threadnote. Notes, links to files, handoffs and the development workflows do not need it.',
      },
      {type: 'heading', text: 'Turn it on'},
      {
        type: 'paragraph',
        text: 'Run these commands in your repository. Then start a new session of your agent.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote graph enable
threadnote graph index
threadnote graph status`,
      },
      {
        type: 'paragraph',
        text: 'The first index reads the whole repository. A large repository can take a long time: in our measurement, IntelliJ Community took 57 minutes with version 4.3.8 on an Apple M1 Max. Later runs read only what changed, if they can. Your agent also gets more tools and a skill for the graph.',
      },
      {type: 'heading', text: 'Turn it off'},
      {
        type: 'paragraph',
        text: 'The data stays on the disk when you turn the graph off. The last two commands show its size and delete it. Your notes and your code do not change.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote graph disable

threadnote graph purge --all
threadnote graph purge --all --apply`,
      },
      {type: 'heading', text: 'Main commands'},
      {
        type: 'table',
        headers: ['Command', 'What it answers'],
        rows: [
          ['`threadnote graph query --query "session refresh"`', 'Where is the code for this subject?'],
          ['`threadnote graph explain --symbol <name>`', 'What is this function or class, and what does it use?'],
          ['`threadnote graph contract --symbol <name>`', 'Who calls it, and which tests cover it?'],
          ['`threadnote graph impact <name>`', 'What can a change of it affect?'],
          ['`threadnote graph path --from <name> --to <name>`', 'How are two parts connected?'],
          ['`threadnote graph analyze`', 'What are the main parts of the repository?'],
          ['`threadnote graph watch`', 'Keeps the graph current while the command runs'],
        ],
      },
      {
        type: 'paragraph',
        text: 'For all commands, run `threadnote graph --help`. The graph can be older than your files, and it can miss a connection. Check the code before you change it.',
      },
      {type: 'heading', text: 'A large repository'},
      {
        type: 'paragraph',
        text: 'You can index only one part of a repository, and the parts that it needs. This is called a scope. In this example, the scope is one application.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote graph scope set storefront --root apps/storefront
threadnote graph scope preview storefront
threadnote graph index --project storefront`,
      },
      {
        type: 'paragraph',
        text: 'To keep files out of the graph, list them in a file with the name `.threadnoteignore`. It uses patterns like `.gitignore`. For questions about several repositories, make a group with `threadnote workset create`, then run `threadnote workset prepare`.',
      },
      {type: 'heading', text: 'Languages'},
      {
        type: 'paragraph',
        text: 'The graph is most exact for TypeScript and JavaScript. It also reads the structure of more than 20 other languages, for example Java, Kotlin, Swift, Python, Go, Rust, C, C++, C#, Ruby and PHP.',
      },
      {type: 'heading', text: 'More details'},
      {
        type: 'list',
        items: [
          '[Turn the graph on, and keep it current](https://github.com/threadnote/threadnote/blob/main/docs/code-graph-readiness.md)',
          '[Scopes in a large repository](https://github.com/threadnote/threadnote/blob/main/docs/code-graph-scopes.md)',
          '[Move a graph to another computer](https://github.com/threadnote/threadnote/blob/main/docs/code-graph-checkpoints.md)',
          '[Problems with the graph](https://github.com/threadnote/threadnote/blob/main/docs/troubleshooting.md#code-graph-indexing-or-a-language-pack-fails)',
        ],
      },
      {type: 'heading', text: 'Earlier measurements'},
      {
        type: 'paragraph',
        text: 'In August 2026 we measured version 4.3.8 on the source code of IntelliJ Community. We did not repeat this for version 6. See [the article](/whats-new/articles/before-you-rewrite-it-in-rust/), [the data (JSON)](/performance-evidence.json), and [the data of a comparison with Graphify (JSON)](/graphify-intellij-evidence.json). We stopped the Graphify run before it was complete.',
      },
    ],
  },
];
