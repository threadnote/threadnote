import type {DocsArticle} from '../docsTypes.js';

export const controlArticles: DocsArticle[] = [
  {
    id: 'agent-files-and-hooks',
    title: 'What Threadnote adds to your agent',
    summary: 'See which files Threadnote changes, which hooks it adds, and how to stop or remove them.',
    keywords: [
      'hooks',
      'install-hooks',
      'AGENTS.md',
      'CLAUDE.md',
      'settings.json',
      'instructions',
      'skills',
      'guidance',
      'no-hooks',
      'context size',
    ],
    body: [
      {
        type: 'paragraph',
        text: 'Threadnote changes a few files of your agent, so that the agent can find and save notes. This page lists these files, shows how much text the agent gets, and tells you how to turn the parts off.',
      },
      {type: 'heading', text: 'See the changes first'},
      {
        type: 'paragraph',
        text: 'Run `setup` without `--apply`. It shows each file that it would change, and changes nothing. Replace `claude` with your agent.',
      },
      {
        type: 'code',
        language: 'sh',
        code: 'threadnote setup claude',
      },
      {type: 'heading', text: 'What setup adds'},
      {
        type: 'list',
        items: [
          '**A connection.** An entry in the MCP settings of the agent. MCP is the standard way for an agent to call other tools. This gives the agent [5 tools](/docs/mcp-reference/) to search, read and save notes.',
          '**Instructions.** One short text, at most 750 characters. It tells the agent to look for notes before it starts, and to save a handoff at the end. A handoff is a status note for the next session.',
          '**Skills.** Three short guides that the agent opens only when it needs them: `threadnote-context`, `threadnote-memory` and `threadnote-health`.',
          '**Hooks.** Commands that the agent runs at fixed moments, for example when it reads a file. Only some agents have them.',
        ],
      },
      {
        type: 'table',
        headers: ['Agent', 'Connection', 'Instructions', 'Skills', 'Hooks'],
        rows: [
          [
            'Claude Code',
            'User settings, through `claude mcp add`',
            '`~/.claude/CLAUDE.md`',
            '`~/.claude/skills/`',
            '`~/.claude/settings.json`',
          ],
          ['Codex', '`~/.codex/config.toml`', '`~/.codex/AGENTS.md`', '`~/.agents/skills/`', '`~/.codex/hooks.json`'],
          [
            'Grok Build (Cursor)',
            '`~/.cursor/mcp.json`',
            '`~/.cursor/rules/threadnote.mdc`',
            '`~/.cursor/skills/`',
            '`~/.cursor/hooks.json`',
          ],
          [
            'omp',
            '`~/.omp/agent/mcp.json`',
            '`~/.omp/agent/AGENTS.md`',
            '`~/.omp/agent/skills/`',
            '`~/.omp/agent/hooks/pre/threadnote.ts`',
          ],
        ],
      },
      {
        type: 'paragraph',
        text: 'Threadnote changes only its own parts of these files. Your other settings and instructions stay. By default, setup does not write into your repository. It also makes a list of your projects, and copies a few documents of the repository, such as `README.md`, into the local search. For other agents, see [Supported agents](/docs/agent-integrations/).',
      },
      {type: 'heading', text: 'When the hooks run'},
      {
        type: 'list',
        items: [
          '**At the session start** (Claude Code, Cursor, omp): shows the titles of up to 3 notes of the project. The newest handoff of your branch comes first. In our tests, the Grok Build app did not run this hook.',
          '**When you send a prompt** (Codex): shows one handoff, only if it fits the task, links to a file, and that code did not change.',
          '**At a file or a command** (Claude Code, Codex, Grok Build): shows the notes that are linked to the file. The agent gets them together with the result.',
          '**After a command** (Claude Code): records a test run on your computer. It shows nothing.',
        ],
      },
      {
        type: 'paragraph',
        text: 'Codex runs a new or changed hook only after you approve it with `/hooks`. Threadnote does not add hooks automatically on Windows. For the limits, and for what your agent sees, read [See notes when your agent opens a file](/docs/notes-in-your-agent/).',
      },
      {type: 'heading', text: 'Turn the hooks off or on'},
      {
        type: 'code',
        language: 'sh',
        code: `# See the hooks of your agents
threadnote doctor

# Remove the hooks of one agent
threadnote install-hooks claude --remove --apply

# Add no hooks to any agent. Hooks that you have stay
threadnote install --no-hooks

# Add hooks again to all connected agents
threadnote install --with-hooks`,
      },
      {
        type: 'paragraph',
        text: 'Threadnote remembers your choice, and updates respect it. Do not delete the hooks by hand: the next update adds them again. The names for `install-hooks` are `claude`, `codex`, `cursor` and `omp`. The name `cursor` is the old name of Grok Build.',
      },
      {
        type: 'paragraph',
        text: 'Without hooks, your agent still has its tools and instructions. It can search for notes, but no note appears by itself. To remove all parts, see [Remove Threadnote](/docs/update-and-repair/#remove-threadnote).',
      },
      {type: 'heading', text: 'Your project rules'},
      {
        type: 'paragraph',
        text: 'Files such as `AGENTS.md` and `CLAUDE.md` in your repository stay the main rules of the project. The Threadnote instructions tell the agent that repository files count more than notes.',
      },
      {
        type: 'paragraph',
        text: 'Optionally, Threadnote can copy decision notes that you select into such a file. Then each person who uses the repository gets them, also without Threadnote. Use this for a few rules that apply to all work.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `# Put one note into the rules file of the repository
threadnote guidance project claude-code --project payments --memory threadnote://user/ana/memories/durable/projects/payments/retry-key.md
threadnote guidance project claude-code --project payments --memory threadnote://user/ana/memories/durable/projects/payments/retry-key.md --apply

# Check if the copy is still current
threadnote guidance status claude-code --project payments

# Remove the copy
threadnote guidance remove claude-code --project payments --apply`,
      },
      {
        type: 'paragraph',
        text: 'Without `--apply`, `project` and `remove` change nothing. The preview does not show the text, so read the note first. Threadnote does not check it for secrets. Read the file before you commit it.',
      },
      {
        type: 'paragraph',
        text: 'Threadnote writes only between its own marks in the file. `threadnote guidance import` does the opposite: it reads the rules file and suggests notes for you to review. `threadnote agents list` shows the file that each agent uses, or why it has none.',
      },
    ],
  },
  {
    id: 'privacy',
    title: 'Privacy, network use and telemetry',
    summary: 'See where your notes are, what leaves your computer and when, and how to delete everything.',
    keywords: [
      'security',
      'secrets',
      'passwords',
      'network',
      'telemetry',
      'DO_NOT_TRACK',
      'data',
      'delete',
      'erase',
      'anonymous',
    ],
    body: [
      {
        type: 'paragraph',
        text: 'Your notes are files on your computer. We do not get them, and you need no account. Threadnote starts with your agent. No service runs all the time.',
      },
      {
        type: 'paragraph',
        text: 'Your agent sends the notes that it reads to the company that runs its model, as it does with your code.',
      },
      {type: 'heading', text: 'Where your notes are'},
      {
        type: 'list',
        items: [
          '**Private notes** are text files in `~/.threadnote/data`. Only your user account can open this folder.',
          '**Shared notes** are also in a Git repository that your team owns. A note goes there only when you share it. See [Share notes through Git](/docs/share-with-git/).',
          '**The search** runs on your computer. Its index is in `~/.threadnote/indexes`.',
        ],
      },
      {type: 'heading', text: 'What leaves your computer'},
      {
        type: 'table',
        headers: ['What', 'Where it goes', 'When', 'How to stop it'],
        rows: [
          [
            'Notes that your agent reads or gets from a hook',
            'The company that runs the model of your agent',
            'During your work',
            '[Turn the hooks off](/docs/agent-files-and-hooks/#turn-the-hooks-off-or-on), or disconnect the agent',
          ],
          [
            'A check for a new version, and the download',
            'GitHub',
            'When an agent starts or runs, at most once in 6 hours if the last check worked',
            '`threadnote update --auto off` stops the installation. `THREADNOTE_NO_UPDATE_CHECK=1` stops the automatic checks too',
          ],
          [
            'A request for the large language model (a download of 4.6 GB)',
            'Hugging Face',
            'One time, in the background, if your computer has 8 GB of memory or more',
            '`threadnote models setup --auto off`',
          ],
          [
            'Notes that you share',
            'The Git repository of your team',
            'When you share, when an agent replaces a shared note, and when Threadnote syncs',
            'Do not share, or [stop sharing a note](/docs/sync-problems/)',
          ],
          [
            'Requests to GitHub, Linear, Pocket or Superhuman Docs',
            'That service',
            'Only after you [add it as a source](/docs/other-sources/)',
            '`threadnote source remove <id> --apply`',
          ],
          [
            'Your question and the project name, when a search finds little',
            'An AI service that you set up yourself',
            'Only if you set `THREADNOTE_EFFECT_AI`, a model, and an address that is not on your computer',
            'It is off by default. Remove `THREADNOTE_EFFECT_AI`',
          ],
          ['Usage statistics', 'telemetry.threadnote.io', 'Only after you accept', 'They are off by default'],
        ],
      },
      {
        type: 'paragraph',
        text: 'A check for a new version can use your GitHub sign-in, if you have one on this computer. This prevents a limit of GitHub for requests without a sign-in.',
      },
      {
        type: 'paragraph',
        text: 'The [local models](/docs/local-models/) run on your computer, so they send nothing. The Manager is a web page that only your computer can open. If you ask it to combine notes, you select the model. With Claude Code, Codex or your own AI service, the text of these notes goes to that company. Your own AI service can also get notes in a review of old notes, but only if you give it a permission file for that.',
      },
      {type: 'heading', text: 'Passwords and keys'},
      {
        type: 'warning',
        text: 'Do not put passwords, keys or customer data into a note. If a private note seems to contain one, Threadnote shows a warning but still saves the note as plain text. Then make the password or key invalid, and replace the note.',
      },
      {
        type: 'paragraph',
        text: 'Threadnote checks a note before it goes to the team. It does not check skills and commands that you share, notes that you copy into a rules file, or an exported file. It looks for known forms, for example private keys, tokens of services such as GitHub, AWS and Slack, passwords in a web address, and lines such as `password: <value>`.',
      },
      {
        type: 'list',
        items: [
          '**When you share a note, or an agent replaces a shared one,** it refuses the note if it finds a password or key. It also refuses paths from your computer. When you share a note, you can tell it to remove the paths. When an agent replaces a shared note, this option does not exist.',
          '**When a note appears at a file, at a session start, in search results,** or in the start summary (`context_brief`), Threadnote hides what it finds. When the agent reads the full note, it gets the stored text.',
          '**What it cannot find:** a password in normal text, a password without a digit, a short password, a key of an unknown form, the name of a customer. Read each note before you share it.',
        ],
      },
      {type: 'heading', text: 'What Threadnote records on your computer'},
      {
        type: 'table',
        headers: ['Record', 'What it contains', 'How long'],
        rows: [
          [
            'Test runs, from the hook in Claude Code',
            'The test program, the test files, the result and the time. Not the command or its output',
            '7 days',
          ],
          ['Used notes', 'Which note was used, how and on which day. Not your question', '180 days'],
          [
            'Counts of your use, in `~/.threadnote/value`',
            'Times, counts and the name of the project. No text of notes or questions',
            '365 days, at most 10,000 entries',
          ],
          [
            'Your feedback on search results, in `~/.threadnote/feedback`',
            'Which note helped or did not help, the project and the time. The question is only a mark that cannot be read as text',
            '365 days, at most 5,000 entries',
          ],
          [
            'Notes that a hook already showed',
            'Marks that cannot be read as text',
            '7 days after the last mark of the session',
          ],
          [
            'Logs',
            'The command or tool, how long it took and the result. No text of notes or questions',
            '6 files of 1 MB at most',
          ],
        ],
      },
      {
        type: 'paragraph',
        text: 'These records do not leave your computer, unless you add logs to an [issue report](/docs/update-and-repair/#report-a-problem). To delete the record of used notes, run `threadnote context unused --delete-record`. To delete the counts and your feedback, run `threadnote value report delete --events --feedback --apply`. You can delete the folder `~/.threadnote/test-runs` at any time.',
      },
      {
        type: 'note',
        text: 'Earlier versions could save a note before the agent shortened a long conversation. Such a note can contain the start of your prompts. Current versions do not do this, but old notes stay. [How to find and delete them](https://github.com/threadnote/threadnote/blob/main/docs/security.md#data-that-the-hooks-store).',
      },
      {type: 'heading', text: 'Usage statistics'},
      {
        type: 'paragraph',
        text: 'Usage statistics (telemetry) are off until you accept them. They help us find slow or broken commands.',
      },
      {
        type: 'table',
        headers: ['Sent, if you accept', 'Never sent'],
        rows: [
          [
            'The name of the command or tool, how long it took and the result',
            'Notes, prompts, questions and search results',
          ],
          [
            'Threadnote version, operating system and processor type',
            'File names, paths, and names of repositories or branches',
          ],
          [
            'Memory use and rough counts, for example “between 64 and 128”',
            'The arguments of a command and exact counts',
          ],
          ['The type of an error', 'The text of an error'],
          ['A random number for the session', 'Your name, account, or a fixed number for your computer'],
        ],
      },
      {
        type: 'paragraph',
        text: 'The data is stored for 14 days in Grafana Cloud in the EU. The hosting companies see your IP address during the transfer, but Threadnote does not store it with the data.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `# See if it is on
threadnote telemetry status

# Read what it would send, then accept
threadnote telemetry enable
threadnote telemetry enable --apply

# Turn it off
threadnote telemetry disable --apply`,
      },
      {
        type: 'paragraph',
        text: 'If a new version wants to send more, statistics stop until you accept again. Only `--auto-accept` changes this. The variables `DO_NOT_TRACK=1` and `THREADNOTE_TELEMETRY=0` always turn statistics off. [The complete list of fields](https://github.com/threadnote/threadnote/blob/main/docs/telemetry.md).',
      },
      {type: 'heading', text: 'Delete your data'},
      {
        type: 'paragraph',
        text: 'To delete one note, run this command with the address of your note, or delete it in the [Manager](/docs/manager/).',
      },
      {
        type: 'code',
        language: 'sh',
        code: 'threadnote forget threadnote://user/ana/memories/durable/projects/payments/retry-key.md',
      },
      {type: 'paragraph', text: 'To delete everything, look at the preview first. Then run the second command.'},
      {
        type: 'code',
        language: 'sh',
        code: `threadnote uninstall --erase-memories --dry-run
threadnote uninstall --erase-memories`,
      },
      {
        type: 'warning',
        text: 'The second command deletes all your private notes. You cannot undo it. It also removes Threadnote from your agents, and deletes the models and the local copy of shared notes.',
      },
      {
        type: 'paragraph',
        text: 'Two things stay. Delete the program folder yourself: `~/.local/share/threadnote` on macOS and Linux, `%LOCALAPPDATA%\\Threadnote` on Windows. Shared notes stay in the Git repository of your team. To remove them there, see [Fix sync problems and remove shared notes](/docs/sync-problems/).',
      },
    ],
  },
  {
    id: 'local-models',
    title: 'Local models',
    summary: 'Learn which models Threadnote uses on your computer, how large they are, and how to work without them.',
    keywords: [
      'Gemma',
      'BGE',
      'embedding',
      'semantic search',
      'download',
      'disk space',
      'memory',
      'RAM',
      'models setup',
      'THREADNOTE_MODEL_SETUP',
      'enrich-memories',
      'offline',
    ],
    body: [
      {
        type: 'paragraph',
        text: 'Threadnote uses two models on your computer to find the right notes. This page tells you how large they are, what they do, and how to stop the large one. Both run on your computer and send nothing.',
      },
      {
        type: 'table',
        headers: ['', 'Search model', 'Language model'],
        rows: [
          ['Name', 'BGE Small', 'Gemma 4'],
          ['Size on the disk', '36.7 MB', '4.6 GB'],
          [
            'How you get it',
            'It is a part of Threadnote',
            'Download in the background after an installation or update',
          ],
          ['Needs', 'Nothing special', '8 GB of memory or more'],
          [
            'What it does',
            'Finds notes with a similar meaning',
            'Checks unclear search results, and adds search words to notes',
          ],
          ['Without it', 'Search uses only the words of your question', 'Search works, but without this second check'],
        ],
      },
      {type: 'heading', text: 'Stop the large model'},
      {
        type: 'paragraph',
        text: 'The first command stops the download, also one that already runs, and prevents later ones. The second command deletes the model if it is already on your disk.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote models setup --auto off
threadnote models remove gemma-4-e4b-it-q4`,
      },
      {
        type: 'paragraph',
        text: 'To get the model again later, run `threadnote models setup --auto on`. To see the state of the download, run `threadnote models setup --status`.',
      },
      {
        type: 'paragraph',
        text: 'To prevent the download from the start, set `THREADNOTE_MODEL_SETUP=off` in your environment before you install. With this variable, Threadnote also does not use a Gemma model that you already have, unless you selected it yourself.',
      },
      {type: 'heading', text: 'When the large model works'},
      {
        type: 'list',
        items: [
          '**Unclear search results.** When your agent searches and no note fits well, the model answers one question for each of the first 8 results: does this note help? This can take up to 3 seconds. A clear result does not need it.',
          '**A new note.** The model can add search words to a decision note, so that you find it with other words.',
          '**Suggested notes.** When your agent suggests notes for review, the model compares them with the notes that you have. This can take up to 10 seconds.',
        ],
      },
      {
        type: 'paragraph',
        text: 'The model uses about 6.2 GB of memory while it works. Threadnote removes it from memory 5 minutes after the last use. A search does not wait until the model is loaded: it returns its result without the check.',
      },
      {
        type: 'paragraph',
        text: 'To keep the model but skip its decisions, add `THREADNOTE_LOCAL_DECISIONS=off` to the `env` part of the `threadnote` entry in the MCP settings of your agent. Then restart the agent.',
      },
      {type: 'heading', text: 'Add search words to old notes'},
      {
        type: 'paragraph',
        text: 'New notes can get their search words when they are saved. For notes that you already have, run this command. Without `--apply`, it only shows which notes it would change.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote enrich-memories
threadnote enrich-memories --apply`,
      },
      {type: 'heading', text: 'Problems'},
      {
        type: 'list',
        items: [
          '**The download stopped.** Check the disk space and the network. Then run `threadnote models setup --retry`. The download continues where it stopped.',
          '**Search finds only exact words.** The small model or its index can be missing. Run `threadnote doctor`, then `threadnote repair`.',
          '**You want a complete index now.** Run `threadnote index rebuild`. It normally returns when the index is ready. If your computer is too busy, it stops with a message. The search by words then works, and Threadnote finishes the rest later.',
        ],
      },
      {
        type: 'paragraph',
        text: 'You can also select another search model. See `threadnote models list` and [the details on GitHub](https://github.com/threadnote/threadnote/blob/main/docs/local-model-setup.md).',
      },
    ],
  },
  {
    id: 'update-and-repair',
    title: 'Update, check and repair',
    summary: 'Keep Threadnote current, find out why something does not work, repair it, or remove it.',
    keywords: [
      'update',
      'auto update',
      'beta',
      'stable',
      'doctor',
      'repair',
      'logs',
      'report-issue',
      'uninstall',
      'remove',
      'troubleshooting',
      'command not found',
    ],
    body: [
      {
        type: 'paragraph',
        text: 'If something does not work, run the two commands below. The first shows what is wrong. The second repairs the parts that belong to Threadnote. It does not delete notes and does not change your repositories.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote doctor
threadnote repair`,
      },
      {type: 'paragraph', text: 'Then start a new session of your agent.'},
      {type: 'heading', text: 'Updates'},
      {
        type: 'paragraph',
        text: 'Threadnote installs its own updates. It looks for a new version when an agent starts or runs, at most once in 6 hours if the last check worked. After an update you get a notification on your desktop. Updates also refresh the [files of your agent](/docs/agent-files-and-hooks/). Your notes stay.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `# See the state of automatic updates
threadnote update --status

# Turn them off or on
threadnote update --auto off
threadnote update --auto on

# Update now
threadnote update`,
      },
      {
        type: 'paragraph',
        text: 'With automatic updates off, Threadnote still tells you about a new version. To stop this too, set `THREADNOTE_NO_UPDATE_CHECK=1`. After an update, an open agent session can still use the old version. Start a new session.',
      },
      {
        type: 'paragraph',
        text: 'To get early versions, run `threadnote update --beta`. To go back, run `threadnote update --stable`. If you come from version 5 or earlier, read [Upgrade from an earlier version](/docs/upgrade/).',
      },
      {type: 'heading', text: 'Check'},
      {
        type: 'paragraph',
        text: '`threadnote doctor` checks the program, your notes folder, the search index, the models, and the connection and hooks of each agent. It changes nothing. Each line starts with `OK`, `WARN` or `FAIL`. Most problems name the command that helps. With `--strict`, the command fails if a check fails, which is useful in a script.',
      },
      {type: 'heading', text: 'Repair'},
      {
        type: 'paragraph',
        text: '`threadnote repair` builds the search index again, installs a missing search model, and restores the connection, instructions and hooks of your connected agents. It respects your choice to have no hooks.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `# See what it would do
threadnote repair --dry-run

# Repair only the notes folder and the index, not the agents
threadnote repair --core-only`,
      },
      {type: 'heading', text: 'Common problems'},
      {
        type: 'list',
        items: [
          '**The command `threadnote` is not found.** Open a new terminal. If this does not help on macOS or Linux, add `~/.local/bin` to your `PATH`.',
          '**The agent does not have the Threadnote tools.** Run `threadnote setup <agent> --apply`, then start a new session. See [Connect your coding agent](/docs/connect-an-agent/).',
          '**The agent does not show notes at a file.** See [See notes when your agent opens a file](/docs/notes-in-your-agent/).',
          '**A search does not find a note that exists.** Run `threadnote doctor`. It names notes that the search cannot find, for example because a backup or another program added the file. Then run `threadnote repair`.',
          '**The update check reports HTTP 403.** GitHub limits requests without a sign-in. Run `gh auth login`, or try again later.',
          '**Several processes run.** Each open agent has its own process. `threadnote processes` lists them.',
        ],
      },
      {
        type: 'paragraph',
        text: 'For problems with shared notes, see [Fix sync problems](/docs/sync-problems/). More cases are in the [troubleshooting guide on GitHub](https://github.com/threadnote/threadnote/blob/main/docs/troubleshooting.md).',
      },
      {type: 'heading', text: 'Report a problem'},
      {
        type: 'paragraph',
        text: 'This command shows the text of a public GitHub issue. It sends nothing. Read the text, and remove private data.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote report-issue \\
  --title "Short description" \\
  --body "What you did, what you expected, and what happened"`,
      },
      {
        type: 'paragraph',
        text: 'To send it, run the same command again with `--apply --approval <code>`. Use the code that the preview prints. This step needs the GitHub CLI (`gh`) and a sign-in.',
      },
      {
        type: 'paragraph',
        text: '`threadnote logs` shows where the log files are. They contain the names of commands, times and types of errors, but no text of your notes. An issue contains logs only if you add `--include-logs`.',
      },
      {type: 'heading', text: 'Remove Threadnote'},
      {
        type: 'paragraph',
        text: 'The first command shows what it would remove. The second removes the `threadnote` command, and the connection, instructions, skills and hooks from all your agents. Your notes and the models stay.',
      },
      {
        type: 'code',
        language: 'sh',
        code: `threadnote uninstall --dry-run
threadnote uninstall`,
      },
      {
        type: 'paragraph',
        text: 'The program folder also stays. Delete it yourself: `~/.local/share/threadnote` on macOS and Linux, `%LOCALAPPDATA%\\Threadnote` on Windows. To delete your notes too, see [Delete your data](/docs/privacy/#delete-your-data).',
      },
      {
        type: 'paragraph',
        text: 'If you installed the [development workflows](/docs/development-workflows/), the folder `.threadnote-dev-skills` stays in the skills folder of your agent, for example in `~/.claude/skills`. The empty folders `dev-spec`, `dev-plan`, `dev-cycle` and `watch-pr` stay too. Delete them yourself. A skill file that you edited is still in its folder.',
      },
      {
        type: 'paragraph',
        text: 'To disconnect only one agent, use `threadnote agents remove <agent> --apply`. This does not work for Claude Code, Codex, Grok Build (Cursor), Copilot in VS Code and omp. For these agents, no command removes only one connection. You can remove their hooks with `threadnote install-hooks <agent> --remove --apply`. Copilot has no Threadnote hooks. `threadnote setup <agent> --undo` also leaves the connection and the instructions of these agents in place.',
      },
    ],
  },
];
