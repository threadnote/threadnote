import type {DocsArticle} from '../docsTypes.js';

const installCommand =
  'curl -fsSL https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.sh | sh';

const whatIsThreadnote: DocsArticle = {
  id: 'what-is-threadnote',
  title: 'What Threadnote does',
  summary: 'Threadnote keeps notes for your coding agents, so a new session or another agent can continue your work.',
  keywords: ['introduction', 'overview', 'memory', 'notes', 'handoff', 'AGENTS.md', 'CLAUDE.md'],
  body: [
    {
      type: 'paragraph',
      text: 'A coding agent forgets your work when the session ends. Threadnote saves what was done, what was decided and what is left, so the next session or another agent can start from there. You can also share selected decisions with your team.',
    },
    {type: 'heading', text: 'What a note is'},
    {
      type: 'paragraph',
      text: 'A note is a text file on your computer. It has a decision or the state of a task, and it can link to the files that it is about. Commands and agent tools call a note a “memory”. A note about the state of a task is a “handoff”. [Read more about notes](/docs/notes/).',
    },
    {type: 'heading', text: 'What happens by itself'},
    {
      type: 'list',
      items: [
        'At the end of a task, the agent saves the state of the work.',
        'At the start of a session, Claude Code sees the titles of up to 3 notes. The newest handoff of your branch comes first. Codex shows no titles. At your message, it can get one handoff that fits. This handoff must link to a file, and that code must not have changed.',
        'When the agent works on a file, it gets the [note about that file](/docs/notes-in-your-agent/).',
        'If the file changed after the note was saved, the agent sees a warning.',
      ],
    },
    {
      type: 'paragraph',
      text: 'Saving works through instructions that Threadnote gives to your agent. An agent usually follows them, but it can forget. The other three points use hooks: commands that your agent runs at a fixed moment. Claude Code, Codex and the Grok Build app show notes at a file. What you get at the start [depends on the agent](/docs/notes-in-your-agent/#which-agents-show-notes). On Windows, you turn the hooks on yourself. Other agents can search the notes.',
    },
    {type: 'heading', text: 'My agent already has a memory. Do I need this?'},
    {
      type: 'paragraph',
      text: 'Maybe not. The built-in memory of Claude Code or Codex works in that product, on your computer. This can be enough if you work alone and use one agent. Threadnote adds these things:',
    },
    {
      type: 'list',
      items: [
        '**Other agents use the same notes.** You can start in Claude Code and continue in Codex.',
        '**Your team can use a decision** that you share. All other notes stay private.',
        '**A note can link to a file.** It appears when an agent works on that file, with a warning if the code changed.',
      ],
    },
    {type: 'paragraph', text: 'You can use both.'},
    {type: 'heading', text: 'Does it run all the time?'},
    {
      type: 'paragraph',
      text: 'No. Your agent starts Threadnote and stops it when the agent closes. Short jobs can also run in the background: an update, the download of a model, or work on the search index.',
    },
    {type: 'heading', text: 'Does it make my agent slower or more expensive?'},
    {
      type: 'paragraph',
      text: 'A little. Your model reads the text that Threadnote adds, and this text costs tokens. The text has limits:',
    },
    {
      type: 'list',
      items: [
        '**In each session:** short instructions, and note titles of at most 1,024 bytes. Codex and Grok Build also load the descriptions of the tools, at most about 12,000 characters. The larger set `core` has about 60,000. Codex gets at most 2,400 bytes for a handoff instead of the titles.',
        '**At a file:** at most 2,000 characters for each file, once in a session for each agent.',
        '**When the agent searches or reads a note:** the results and the note. Long notes cost more.',
      ],
    },
    {
      type: 'paragraph',
      text: 'The agent also waits while a hook looks for notes. At a file, this stops after 8 seconds at most. At your message in Codex, it stops after 10 seconds at most. Then the agent continues without the note. You can [turn the hooks off](/docs/notes-in-your-agent/#turn-it-off-or-on).',
    },
    {type: 'heading', text: 'When AGENTS.md is enough'},
    {
      type: 'paragraph',
      text: 'A rules file such as `AGENTS.md` or `CLAUDE.md` is enough when you have a few rules that each session needs and that do not change often. In [our own test](/#evidence), a rule in `AGENTS.md` worked as well as the same rule in a note.',
    },
    {
      type: 'paragraph',
      text: 'Threadnote helps when the knowledge grows or changes: the state of a task, the reason for a decision, a failed attempt, or a rule for one file. You can use both. Keep the short rules in `AGENTS.md`, and let the agent save the rest.',
    },
    {type: 'heading', text: 'Limits'},
    {
      type: 'list',
      items: [
        'A note can be wrong or old. The code counts more than the note.',
        'The notes stay on your computer, but your agent sends the notes that it reads to the company that runs its model. See [Privacy](/docs/privacy/).',
      ],
    },
    {type: 'paragraph', text: 'Next: [install Threadnote](/docs/installation/).'},
  ],
};

const installation: DocsArticle = {
  id: 'installation',
  title: 'Install Threadnote',
  summary: 'Install the threadnote command on macOS, Linux or Windows, and control what it downloads.',
  keywords: ['install', 'macOS', 'Linux', 'Windows', 'PowerShell', 'PATH', 'download', 'doctor', 'Gemma'],
  body: [
    {
      type: 'paragraph',
      text: 'One command installs Threadnote. You need Git on your computer. You do not need an account, a server, Node or Python.',
    },
    {
      type: 'note',
      text: 'Do you already have Threadnote? Read [Upgrade from an earlier version](/docs/upgrade/).',
    },
    {type: 'heading', text: 'Before you start: the 4.6 GB model'},
    {
      type: 'paragraph',
      text: 'On a computer with 8 GB of memory or more, Threadnote downloads a language model of about 4.6 GB in the background. It helps when a search has no clear answer. Threadnote works without it. To install without the model, use the second command below.',
    },
    {type: 'heading', text: 'macOS and Linux'},
    {type: 'paragraph', text: 'The normal installation:'},
    {type: 'code', language: 'sh', code: installCommand},
    {type: 'paragraph', text: 'Or the installation without the 4.6 GB model:'},
    {
      type: 'code',
      language: 'sh',
      code: `${installCommand} -s -- --no-model-setup\nexport PATH="$HOME/.local/bin:$PATH"\nthreadnote models setup --auto off`,
    },
    {type: 'paragraph', text: 'The last line keeps the model off after updates too.'},
    {type: 'heading', text: 'Windows'},
    {type: 'paragraph', text: 'Run this in PowerShell:'},
    {
      type: 'code',
      language: 'powershell',
      code: `irm https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.ps1 | iex`,
    },
    {
      type: 'paragraph',
      text: 'To install without the 4.6 GB model, run these lines instead. After that, open a new terminal and run `threadnote models setup --auto off`.',
    },
    {
      type: 'code',
      language: 'powershell',
      code: `$env:THREADNOTE_MODEL_SETUP = 'off'
irm https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.ps1 | iex`,
    },
    {
      type: 'paragraph',
      text: 'The Windows program is not signed, so Windows can show a SmartScreen warning. The installer compares the download with its published SHA-256 checksum on all systems.',
    },
    {type: 'heading', text: 'Check the result'},
    {type: 'paragraph', text: 'Open a new terminal. Then run:'},
    {type: 'code', language: 'sh', code: `threadnote doctor`},
    {type: 'paragraph', text: 'You get one line for each check. These are three good lines:'},
    {
      type: 'code',
      language: 'text',
      code: `OK   Threadnote home: /Users/ana/.threadnote
OK   storage layout: version 2
OK   embedding model: bge-small-en-v1.5-q8; 384 dimensions; verified`,
    },
    {type: 'paragraph', text: 'Soon after the installation, two `WARN` lines are normal:'},
    {
      type: 'list',
      items: [
        '`local generation model: optional` means that the 4.6 GB model is not there. It is still downloading, or you turned it off.',
        '`vector recall index` with the word `deferred` or `queued` means that Threadnote still prepares the search by meaning. The search by words already works.',
      ],
    },
    {
      type: 'paragraph',
      text: 'If you see `FAIL`, follow the text of that line, or read [Update, check and repair](/docs/update-and-repair/).',
    },
    {type: 'heading', text: 'What it downloads'},
    {
      type: 'table',
      headers: ['Part', 'Size', 'When'],
      rows: [
        ['The program', 'About 170 to 200 MB, and about 440 MB on the disk', 'During the installation'],
        [
          'Search model',
          '36.7 MB, already inside the program',
          'No download. It finds notes by meaning, not only by words',
        ],
        [
          'Language model (Gemma 4)',
          'About 4.6 GB',
          'In the background, only on a computer with 8 GB of memory or more and enough disk space',
        ],
        ['Updates', 'The size of the program', 'In the background, when a new version is available'],
      ],
    },
    {type: 'paragraph', text: 'See [Local models](/docs/local-models/) for what the two models do.'},
    {type: 'heading', text: 'Stop the large model or the updates later'},
    {
      type: 'paragraph',
      text: 'The first command also stops a download that is already running. Both commands work on all systems.',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote models setup --auto off
threadnote update --auto off`,
    },
    {type: 'heading', text: 'See a change before you make it'},
    {
      type: 'paragraph',
      text: 'Some commands have the option `--apply`, for example `threadnote setup`. Without `--apply`, they only show what they would do. Other commands act at once. Most of these have `--dry-run`, which shows the change first.',
    },
    {type: 'heading', text: 'Try beta versions'},
    {type: 'code', language: 'sh', code: `${installCommand} -s -- --beta`},
    {type: 'heading', text: 'The terminal cannot find threadnote'},
    {
      type: 'paragraph',
      text: 'On macOS and Linux, the command is in `~/.local/bin`. If this folder is not on your `PATH`, the installer adds it to the profile of your shell. The terminal that is already open does not know it yet. Open a new terminal, or run:',
    },
    {type: 'code', language: 'sh', code: 'export PATH="$HOME/.local/bin:$PATH"'},
    {
      type: 'paragraph',
      text: 'On Windows, the installer adds the folder to your user `PATH`. Open a new terminal.',
    },
    {type: 'heading', text: 'What changes on your computer'},
    {
      type: 'list',
      items: [
        'Your notes, models and settings are in `~/.threadnote`.',
        'On macOS and Linux, the program is in `~/.local/share/threadnote`.',
        'A first installation connects no agent. You do that in the next step.',
        'If an agent is already connected, the installer updates its Threadnote instructions, skills and hooks.',
      ],
    },
    {type: 'heading', text: 'Remove Threadnote'},
    {
      type: 'paragraph',
      text: '`threadnote uninstall` removes the command and the connections to your agents. Your notes stay. Add `--dry-run` to see the changes first. [Update, check and repair](/docs/update-and-repair/) has the details.',
    },
    {type: 'paragraph', text: 'Next: [connect your coding agent](/docs/connect-an-agent/).'},
  ],
};

const connectAnAgent: DocsArticle = {
  id: 'connect-an-agent',
  title: 'Connect your coding agent',
  summary: 'Connect Claude Code, Codex, Grok Build (Cursor) or another agent, and check that it can use your notes.',
  keywords: ['setup', 'Claude Code', 'Codex', 'Cursor', 'Grok Build', 'Copilot', 'MCP', 'hooks', 'undo'],
  body: [
    {
      type: 'paragraph',
      text: 'After this step, your agent can save, find and read notes. You need one command, a restart, and in Codex one approval.',
    },
    {type: 'heading', text: '1. Run setup in your repository'},
    {
      type: 'code',
      language: 'sh',
      code: `cd /path/to/your/repo
threadnote setup claude          # shows the plan, changes nothing
threadnote setup claude --apply  # makes the changes`,
    },
    {type: 'paragraph', text: 'Replace `claude` with the name of your agent:'},
    {
      type: 'table',
      headers: ['Agent', 'Name in the command'],
      rows: [
        ['Claude Code', '`claude`'],
        ['Codex', '`codex`'],
        ['Grok Build (Cursor)', '`cursor`'],
        ['GitHub Copilot in VS Code', '`copilot`'],
      ],
    },
    {
      type: 'paragraph',
      text: 'Grok Build is the new name of Cursor. The command still uses the old name `cursor`, for the new app and for the older Cursor app.',
    },
    {type: 'heading', text: '2. Restart the agent'},
    {type: 'paragraph', text: 'Close the agent and start it again. An open session does not see the new tools.'},
    {type: 'heading', text: '3. Codex: approve the hooks'},
    {
      type: 'paragraph',
      text: 'A hook is a command that the agent runs at a fixed moment. Codex skips a new hook until you review it. In the Codex terminal program, open `/hooks` and approve the Threadnote hooks. In the Codex app, use **Settings > Hooks**. Until then, Codex can search and save notes, but it does not show them by itself.',
    },
    {type: 'heading', text: '4. Check that it works'},
    {type: 'paragraph', text: 'Ask your agent in a new session:'},
    {type: 'code', language: 'text', code: 'Search Threadnote for notes about this project.'},
    {
      type: 'paragraph',
      text: 'The agent must call the Threadnote tool `recall_context`. It can ask you first if it may use the tool. The result has no notes about your work yet. It can have parts of your `README.md` or `AGENTS.md`, because setup copied them into the search. Both are correct.',
    },
    {
      type: 'paragraph',
      text: 'Your agent shows the name of each tool that it calls. So you can see when it uses Threadnote:',
    },
    {
      type: 'table',
      headers: ['Tool', 'What the agent does'],
      rows: [
        ['`context_brief`', 'Gets a start summary for a task'],
        ['`recall_context`', 'Searches the notes'],
        ['`read_context`', 'Reads one note'],
        ['`remember_context`', 'Saves a note'],
        ['`memory_write_status`', 'Checks if a note was saved'],
      ],
    },
    {
      type: 'paragraph',
      text: 'If the agent does not know these tools, restart it and run `threadnote doctor`. The line `agent hooks` in the output shows the state of the hooks. Larger sets of tools are in [Agent tools](/docs/mcp-reference/).',
    },
    {type: 'paragraph', text: 'Next: [do your first task](/docs/first-task/).'},
    {type: 'heading', text: 'What setup changes'},
    {
      type: 'list',
      items: [
        'It adds Threadnote to the MCP settings of the agent. MCP is the connection that lets an agent use tools of another program.',
        'It adds a short text to the personal instructions of the agent, for example `~/.claude/CLAUDE.md`, and three skills.',
        'It adds hooks, if the agent supports them. On Windows, run `threadnote install-hooks <agent> --apply` yourself.',
        'It copies these files of your repository into the search of Threadnote: `AGENTS.md`, `CLAUDE.md`, `README.md`, `CONTRIBUTING.md`, the pull request templates, the Markdown files in `docs`, `.claude` and `.agents`, and `AGENTS.md` and `CLAUDE.md` in `.github`.',
      ],
    },
    {
      type: 'paragraph',
      text: 'Everything runs on your computer. There is no port, token or account to set up. [What Threadnote adds to your agent](/docs/agent-files-and-hooks/) lists each file.',
    },
    {type: 'heading', text: 'Connect a second agent'},
    {
      type: 'paragraph',
      text: 'Run `threadnote setup` again with the other name. All connected agents on this computer use the same notes.',
    },
    {type: 'heading', text: 'Other agents'},
    {
      type: 'paragraph',
      text: 'Threadnote also knows Gemini CLI, OpenCode, Zed, Junie and others. This list shows the exact command for each one:',
    },
    {type: 'code', language: 'sh', code: 'threadnote agents list'},
    {
      type: 'paragraph',
      text: 'For some agents the command is `threadnote agents install <name> --apply`. It connects the agent, but it does not prepare your repository. `threadnote setup` does both. If setup stops in the middle, run it again: it continues where it stopped.',
    },
    {
      type: 'paragraph',
      text: 'Some agents have only manual instructions. See [Supported agents](/docs/agent-integrations/). For agents that run in the cloud, see [Choose a setup for cloud agents](/docs/cloud-agents/).',
    },
    {type: 'heading', text: 'Undo'},
    {type: 'code', language: 'sh', code: 'threadnote setup claude --undo\nthreadnote setup claude --undo --apply'},
    {
      type: 'paragraph',
      text: 'The first command shows what it will remove. Run both in the same repository where you ran setup. Undo removes the hooks that setup added, but the next installation, repair or update adds them again. To keep them off, run `threadnote install-hooks claude --remove --apply`. Claude Code stays connected to Threadnote. To disconnect it, see [Update, check and repair](/docs/update-and-repair/). Your notes stay.',
    },
  ],
};

const firstTask: DocsArticle = {
  id: 'first-task',
  title: 'Your first task',
  summary: 'Do one small task with your agent, look at the saved note, and continue the task in a new session.',
  keywords: [
    'quick start',
    'getting started',
    'first session',
    'continue',
    'resume',
    'handoff',
    'Manager',
    'context_brief',
  ],
  body: [
    {
      type: 'paragraph',
      text: 'This page shows in two sessions what Threadnote does for you. Use your own repository and a small real task. Before you start, [install Threadnote](/docs/installation/) and [connect your agent](/docs/connect-an-agent/).',
    },
    {type: 'heading', text: '1. First session: work as usual'},
    {type: 'paragraph', text: 'Give your agent a normal task, for example:'},
    {
      type: 'code',
      language: 'text',
      code: 'Some payments still fail after the last retry. Make sendPayment more reliable and run the tests.',
    },
    {
      type: 'paragraph',
      text: 'You do not have to mention Threadnote. At the start, the agent gets a summary of the notes about the task, with the tool `context_brief`. In a new project there are none yet. If it starts without this call, say: “First ask Threadnote what we know about this task.”',
    },
    {type: 'heading', text: '2. The agent saves a handoff'},
    {
      type: 'paragraph',
      text: 'At the end of the task, the agent saves a handoff: a status note for the next session. You see a call of the tool `remember_context` on the screen. The agent does not ask you about the text, because the note is private. But your agent program may ask if it can use the tool. Allow it. The text looks like this:',
    },
    {
      type: 'code',
      language: 'text',
      code: `Done in working tree, uncommitted: 1s then 2s backoff between attempts.
Verification: npm test, 5 pass.
Risk: cause of the remaining failures is unconfirmed.
Next step: check failure reasons.`,
    },
    {
      type: 'paragraph',
      text: 'The agent saves because its instructions say so, and it can forget. If you do not see `remember_context`, say: “Save a handoff.”',
    },
    {type: 'heading', text: '3. Save a decision'},
    {type: 'paragraph', text: 'If you decided something that later work must know, tell the agent:'},
    {
      type: 'code',
      language: 'text',
      code: 'Remember: a payment retry must keep the original idempotency key. Link the note to the retry file.',
    },
    {
      type: 'paragraph',
      text: 'The agent confirms the save. When an agent later works on that file, it can get this note. See [Link a note to a file or function](/docs/link-notes-to-files/).',
    },
    {type: 'heading', text: '4. Look at your notes'},
    {type: 'code', language: 'sh', code: 'threadnote manage'},
    {
      type: 'paragraph',
      text: 'The Manager opens in your browser. Open **Library** and find the handoff and the decision. This is exactly the text that a later session can read. You can correct or delete it. See [Browse notes in the Manager](/docs/manager/).',
    },
    {type: 'heading', text: '5. Second session: continue'},
    {type: 'paragraph', text: 'Close the session. Open a new one in the same repository and ask:'},
    {type: 'code', language: 'text', code: 'What did we do last, and what is left to do?'},
    {
      type: 'paragraph',
      text: 'The agent answers from the notes: what is done, what was tested, and the next step. Check that it names the correct state. Then say “continue”. You can also ask this in another connected agent. It uses the same notes.',
    },
    {type: 'heading', text: 'If the new session knows nothing'},
    {
      type: 'list',
      items: [
        'Check in the Manager that the handoff exists. If it does not, ask the first agent to save it.',
        'Start the agent in the same repository. Threadnote uses the name of the repository to choose the notes.',
        'Run `threadnote doctor`. Restart the agent if you connected it a short time ago.',
      ],
    },
    {type: 'heading', text: 'Use the command line instead'},
    {type: 'paragraph', text: 'You can ask for the same start summary yourself:'},
    {type: 'code', language: 'sh', code: 'threadnote context brief --task "Continue the payment retry work"'},
    {type: 'heading', text: 'What to do next'},
    {
      type: 'list',
      items: [
        'Learn [which notes the agent saves](/docs/notes/).',
        'Share a decision with your team: [Share notes through Git](/docs/share-with-git/). Handoffs are never shared through Git. On a [team server](/docs/team-memory-server/), its agents can read handoffs that are saved there.',
        'For a large feature, try the optional [development workflows](/docs/development-workflows/).',
      ],
    },
  ],
};

const upgrade: DocsArticle = {
  id: 'upgrade',
  title: 'Upgrade from an earlier version',
  summary: 'Update to Threadnote 6 from version 5, 4 or 3, keep your notes, and see what works differently.',
  keywords: ['upgrade', 'update', 'migrate', '6.0', 'version 5', 'version 4', 'version 3', 'OpenViking', 'downgrade'],
  body: [
    {
      type: 'paragraph',
      text: 'You update in place. Your notes, shared teams, models and agent connections stay. You do not have to run setup again.',
    },
    {type: 'warning', text: 'Do not delete or rename `~/.threadnote`. It has your notes.'},
    {type: 'heading', text: 'From version 5'},
    {
      type: 'paragraph',
      text: '**1. Close your agents.** Stop development workflows first. An agent that runs during the update keeps the old version.',
    },
    {type: 'paragraph', text: '**2. Update and check:**'},
    {type: 'code', language: 'sh', code: 'threadnote update\nthreadnote doctor'},
    {
      type: 'paragraph',
      text: 'The update shows how many records and old handoffs it wants to move, and asks you first. `threadnote update --yes` answers yes to these questions. If the update stops before it is complete, run `threadnote update` again.',
    },
    {
      type: 'paragraph',
      text: '**3. Start your agents again.** In Codex, open `/hooks` and approve the Threadnote hooks.',
    },
    {
      type: 'paragraph',
      text: '**4. Refresh the copied documents.** Threadnote now finds more forms of tokens and private keys. This removes the stored copies of files that have one. It does not find lines such as `password: <value>`. Run the second command only if you used it before:',
    },
    {type: 'code', language: 'sh', code: 'threadnote seed\nthreadnote seed-skills'},
    {type: 'heading', text: 'If Threadnote updated itself'},
    {
      type: 'paragraph',
      text: 'An automatic update asks no questions. If many old handoffs wait, it archives them. It does not move the records of the development workflows, because an agent can still use them. `threadnote doctor` then shows a warning. Close your agents and run this command. Then continue with step 3.',
    },
    {
      type: 'code',
      language: 'sh',
      code: 'threadnote migrate-workflow-records --apply',
    },
    {type: 'heading', text: 'What is different in version 6'},
    {
      type: 'list',
      items: [
        '**Notes at the file.** When an agent works on a file, it sees the note about it. This works in Claude Code, Codex and Grok Build (Cursor). The note comes together with the result of the step that first names the file. See [See notes when your agent opens a file](/docs/notes-in-your-agent/).',
        '**Hooks are on by default.** Installation and updates add them to each connected agent, also if you removed them in version 5. To remove them, run `threadnote install-hooks <agent> --remove --apply`. Version 6 remembers this choice. On Windows, hooks are not added automatically.',
        '**The code graph is off.** Agents get no graph tools, and nothing builds an index in the background. An existing index stays on the disk. You can [turn it on again](/docs/code-graph/).',
        '**Old handoffs are archived.** They leave the normal search, but nothing is deleted. See [the rules](/docs/keep-notes-current/#old-handoffs-are-archived).',
        '**Workflow records have their own folder.** They no longer appear between your notes. Their addresses stay the same.',
        '**A new connection gets fewer tools.** The default toolset `coding` has 5 tools. An existing connection keeps its toolset. To change it, see [Agent tools](/docs/mcp-reference/).',
        '**Development workflows are optional.** They are skills: instructions for a certain kind of work. A new connection gets them only with `--dev-skills`. If you already use them, the update keeps them current.',
        '**One team server.** The organization service and its commands are gone. The [team memory server](/docs/team-memory-server/) replaces it. At first, agents can read the shared notes there and save handoffs, but no decisions. The owner of the server can allow more.',
      ],
    },
    {type: 'heading', text: 'From version 4'},
    {
      type: 'paragraph',
      text: 'Use the same steps as from version 5. Your version 4 notes stay readable, and you do not have to rewrite them. Do not run `threadnote migrate`, unless Threadnote asks you to.',
    },
    {type: 'heading', text: 'From version 3'},
    {
      type: 'paragraph',
      text: 'Version 3 cannot update itself to version 6. [Install Threadnote 6](/docs/installation/), then copy your old notes from `~/.openviking`:',
    },
    {type: 'code', language: 'sh', code: 'threadnote migrate\nthreadnote migrate --apply\nthreadnote doctor'},
    {
      type: 'paragraph',
      text: 'The first command shows the plan. The second one copies your notes and checks each copy. It does not delete `~/.openviking`. Keep that folder until you have checked your notes. Then [connect your agent](/docs/connect-an-agent/).',
    },
    {type: 'heading', text: 'Go back to version 5'},
    {
      type: 'paragraph',
      text: 'Close your agents. Version 5 finds the workflow records only in their old place, so move them back first. Then turn off automatic updates and install version 5. On macOS and Linux:',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote migrate-workflow-records --undo --apply
threadnote update --auto off
curl -fsSL https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.sh | THREADNOTE_VERSION=5.5.2 sh
threadnote repair`,
    },
    {type: 'paragraph', text: 'On Windows, in PowerShell:'},
    {
      type: 'code',
      language: 'powershell',
      code: `threadnote migrate-workflow-records --undo --apply
threadnote update --auto off
$env:THREADNOTE_VERSION = '5.5.2'
irm https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.ps1 | iex
Remove-Item Env:THREADNOTE_VERSION
threadnote repair`,
    },
    {
      type: 'paragraph',
      text: 'Your notes and shared teams stay. Archived handoffs stay archived. Workflow skills and hooks can stay at version 6. The [migration guide on GitHub](https://github.com/threadnote/threadnote/blob/main/docs/migration.md#go-back-to-5x) has the commands for them.',
    },
  ],
};

export const startArticles: DocsArticle[] = [whatIsThreadnote, installation, connectAnAgent, firstTask, upgrade];
