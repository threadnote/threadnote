import type {DocsArticle} from '../docsTypes.js';

const cloudAgents: DocsArticle = {
  id: 'cloud-agents',
  title: 'Choose a setup for cloud agents',
  summary: 'Give cloud agents your notes: with your own Git repository, or with a team memory server.',
  keywords: [
    'cloud',
    'remote agent',
    'Cursor cloud',
    'Grok Build',
    'Codex cloud',
    'Claude Code on the web',
    'virtual machine',
    'team server',
  ],
  body: [
    {
      type: 'paragraph',
      text: 'A cloud agent works on a computer of its provider, so it cannot see the notes on your computer. There are two ways to give it notes. Both use Git repositories for the notes.',
    },
    {type: 'heading', text: 'Compare the two ways'},
    {
      type: 'table',
      headers: ['', 'Personal setup', 'Team memory server'],
      rows: [
        ['Good for', 'One person, or a small shared environment', 'Many agents and people'],
        ['You need', 'A private Git repository', 'A server, an S3 bucket and a GitHub App'],
        ['Threadnote is installed in the cloud environment', 'Yes', 'No'],
        ['Works with', 'Grok Build (Cursor) and Codex', 'Agents that can call a remote MCP server'],
        ['Handoffs', 'Stay on the cloud computer and can be lost', 'Stay on the server for the next agent'],
        [
          'A person can approve notes in Git',
          'No. Codex asks you in the chat. Grok Build can save and push without a question.',
          'Yes, with proposals',
        ],
      ],
    },
    {
      type: 'paragraph',
      text: 'MCP is the connection between an agent and its tools. A handoff is a status note for the next session.',
    },
    {type: 'heading', text: 'Our recommendation'},
    {
      type: 'list',
      items: [
        '**Start with the personal setup** if you use [Cursor cloud agents](/docs/personal-cursor-cloud/) or [Codex cloud](/docs/personal-codex-cloud/) for yourself.',
        '**Use the server** if your team has many cloud agents, or if each person needs different rights. See [Run a team memory server](/docs/team-memory-server/).',
      ],
    },
    {type: 'heading', text: 'Claude Code in the cloud'},
    {
      type: 'paragraph',
      text: 'Claude Code has no personal setup command. It can use the server, or it can show shared notes when it opens a file. The rest of this section is about the second way.',
    },
    {
      type: 'warning',
      text: 'We tested this only with a public notes repository. A private one can fail. Your notes must still be private: do not make the repository public for this. If it fails, use the server.',
    },
    {
      type: 'paragraph',
      text: 'Run this command on your computer, and commit the changed file `.claude/settings.json`:',
    },
    {
      type: 'code',
      language: 'sh',
      code: `# Shows the change
threadnote install-hooks claude --target cloud --project /path/to/your-repository
# Makes the change
threadnote install-hooks claude --target cloud --project /path/to/your-repository --apply`,
    },
    {type: 'paragraph', text: 'Then add this to the setup script of the cloud environment:'},
    {
      type: 'code',
      language: 'sh',
      code: `curl -fsSL https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.sh | \\
  THREADNOTE_BIN_DIR=/usr/local/bin sh -s -- --no-start --no-model-setup
/usr/local/bin/threadnote share init https://github.com/your-org/team-notes.git --read-only`,
    },
    {
      type: 'paragraph',
      text: 'The environment needs read access to the notes repository. Do not add the notes repository to the session. Claude Code runs these hooks only in a session with one repository. The [technical description](https://github.com/threadnote/threadnote/blob/main/docs/memory-code-citations.md#cloud-agents) has the limits.',
    },
    {
      type: 'note',
      text: 'Your cloud agent reads the notes. So they go to the provider of the agent, as your code does.',
    },
  ],
};

const personalCursorCloud: DocsArticle = {
  id: 'personal-cursor-cloud',
  title: 'Cursor cloud agents',
  summary: 'Give your own Grok Build (Cursor) cloud agents notes from a private Git repository, without a server.',
  keywords: [
    'Cursor',
    'Grok Build',
    'cloud cursor bootstrap',
    'cloud cursor config',
    'cloud cursor verify',
    'environment',
    'install script',
    'build',
    'MCP',
  ],
  body: [
    {
      type: 'paragraph',
      text: 'With this setup, your Grok Build (Cursor) cloud agents can search and save notes. The notes are in a private Git repository, so they stay when the cloud computer is deleted. The commands still use the old name `cursor`.',
    },
    {type: 'heading', text: '1. Create a repository for the notes'},
    {
      type: 'paragraph',
      text: 'Create a private repository on your Git host. Do not use the repository of your code. The Git account that you connect to your cloud agents must be able to read and push it.',
    },
    {type: 'heading', text: '2. Add the install script'},
    {
      type: 'paragraph',
      text: 'Open the [cloud agents dashboard](https://grok.com/dashboard/cloud-agents), create an environment for your code, and add this to **Install script**. Use the address of your repository:',
    },
    {
      type: 'code',
      language: 'sh',
      code: `set -eu

curl -fsSL https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.sh | \\
  sh -s -- --no-start --no-model-setup

"$HOME/.local/bin/threadnote" cloud cursor bootstrap \\
  --remote https://github.com/you/your-notes.git \\
  --team personal \\
  --user cursor-cloud \\
  --agent-id cursor-cloud`,
    },
    {
      type: 'paragraph',
      text: 'Save it. This starts a build, and new agents use the result. If your repository has a file `.cursor/environment.json`, put the script in the `install` key of that file.',
    },
    {
      type: 'paragraph',
      text: '`--team` is a name for this repository of notes. Do not change `--user` and `--agent-id` later, because Threadnote uses them to find the notes again. Never put a password or a token in the address: the command refuses it.',
    },
    {type: 'heading', text: '3. Connect the agent to Threadnote'},
    {
      type: 'paragraph',
      text: 'The agent uses Threadnote through MCP, the connection between an agent and its tools. Run this on your computer to get the settings:',
    },
    {
      type: 'code',
      language: 'sh',
      code: 'threadnote cloud cursor config --user cursor-cloud --agent-id cursor-cloud',
    },
    {
      type: 'paragraph',
      text: 'Open [cursor.com/agents](https://cursor.com/agents), the web app of Grok Build. Add a personal server with the name `threadnote` in the MCP menu. Paste the settings, save them, and turn the server on.',
    },
    {
      type: 'warning',
      text: 'Do not run `threadnote mcp-install cursor` in the cloud environment. That command is for the desktop app.',
    },
    {type: 'heading', text: '4. Check it'},
    {type: 'paragraph', text: 'Start a new cloud agent, and tell it to run this command in your code folder:'},
    {
      type: 'code',
      language: 'sh',
      code: '"$HOME/.local/bin/threadnote" cloud cursor verify --cwd "$PWD"',
    },
    {
      type: 'paragraph',
      text: 'The last line must be `Status: ok`. Then ask the agent to save a harmless note, and look for the new commit in your notes repository. Start a second agent, and ask it to find the note.',
    },
    {type: 'heading', text: 'What stays and what can be lost'},
    {
      type: 'list',
      items: [
        '**Decision notes** go to the Git repository at once. The agent can do this without a preview. A failed push is a failed save.',
        '**Handoffs** stay on the cloud computer and can be lost with it. If the next session needs something, ask the agent to save it as a decision note.',
        '**On your computer,** run `threadnote share init` with the same address to use the same notes there. See [Share notes through Git](/docs/share-with-git/).',
      ],
    },
    {type: 'heading', text: 'Show notes when the agent opens a file'},
    {
      type: 'paragraph',
      text: 'This is optional. Run this command on your computer, and commit the changed file `.cursor/hooks.json`:',
    },
    {
      type: 'code',
      language: 'sh',
      code: 'threadnote install-hooks cursor --target cloud --project /path/to/your-repository --apply',
    },
    {
      type: 'paragraph',
      text: 'The hook runs the command `threadnote`. The install script puts it in `~/.local/bin`, so this folder must be on the `PATH` of the cloud environment. If it is not, no note appears and there is no error. See [what the agent sees](/docs/notes-in-your-agent/).',
    },
    {type: 'heading', text: 'Use more than one repository'},
    {
      type: 'paragraph',
      text: 'Run `cloud cursor bootstrap` once for each repository, with another `--team` name and the same `--user` and `--agent-id`. You can use up to 16. The agent searches all of them, and it must name the team when it saves a decision note. The settings from step 3 stay the same.',
    },
    {type: 'heading', text: 'Problems'},
    {
      type: 'table',
      headers: ['What you see', 'What to do'],
      rows: [
        [
          '“repository not found” in the build',
          'Check the address. Check also that the connected Git account can read and push the repository.',
        ],
        [
          '“No writable Cursor Cloud memory shares are registered yet”',
          'Wait until the build is complete. If this does not help, read the log of the build.',
        ],
        [
          'No notes are found, but the repository has notes',
          'Use the same `--user` and `--agent-id` in the install script and in the settings from step 3. Then build again.',
        ],
        [
          'The agent has no Threadnote tools',
          'Turn on the `threadnote` server in the MCP menu, and start a new agent.',
        ],
      ],
    },
  ],
};

const personalCodexCloud: DocsArticle = {
  id: 'personal-codex-cloud',
  title: 'Codex cloud',
  summary: 'Give your own Codex cloud tasks notes from a private Git repository, without a server.',
  keywords: [
    'Codex',
    'cloud codex bootstrap',
    'cloud codex start',
    'cloud codex verify',
    'environment',
    'Install script',
    'Start skill',
    'publish',
  ],
  body: [
    {
      type: 'paragraph',
      text: 'With this setup, your Codex cloud tasks can search and save notes. The notes are in a private Git repository, so the next task can use them too.',
    },
    {type: 'heading', text: '1. Create a repository for the notes'},
    {
      type: 'paragraph',
      text: 'Create a private repository on your Git host. Do not use the repository of your code. The environment must be able to read and push both repositories.',
    },
    {type: 'heading', text: '2. Allow the network addresses'},
    {
      type: 'paragraph',
      text: 'Create an environment in Codex, or edit one. If its internet access is limited, add these addresses under **Additional allowed domains**. Add your Git host too, if it is not GitHub:',
    },
    {
      type: 'code',
      language: 'text',
      code: `raw.githubusercontent.com
api.github.com
github.com
release-assets.githubusercontent.com`,
    },
    {type: 'heading', text: '3. Add the install script'},
    {type: 'paragraph', text: 'Add this to **Install script**. Use the address of your repository:'},
    {
      type: 'code',
      language: 'sh',
      code: `set -eu

curl -fsSL https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.sh | \\
  sh -s -- --no-start --no-model-setup

"$HOME/.local/bin/threadnote" cloud codex bootstrap \\
  --remote https://github.com/you/your-notes.git \\
  --team personal \\
  --user codex-cloud \\
  --agent-id codex-cloud \\
  --cwd "$PWD"

"$HOME/.local/bin/threadnote" cloud codex verify --cwd "$PWD"`,
    },
    {
      type: 'paragraph',
      text: '`--team` is a name for this repository of notes. Do not change `--user` and `--agent-id` later, because Threadnote uses them to find the notes again. Never put a password or a token in the address: the command refuses it.',
    },
    {type: 'heading', text: '4. Add the start skill, and publish'},
    {
      type: 'paragraph',
      text: 'The start skill is a text that the agent follows at the start of each task. Copy this text to **Start skill**:',
    },
    {
      type: 'code',
      language: 'text',
      code: `---
name: threadnote-start
description: Refresh personal Threadnote Git memory and load skills at task startup.
---

Enter the source checkout and run:
$HOME/.local/bin/threadnote cloud codex start --cwd "$PWD"
Keep HOME and CODEX_HOME as they are. If the command fails, report its message.

Then read these two files, and follow them during this task:
$HOME/.agents/skills/threadnote-context/SKILL.md
$HOME/.agents/skills/threadnote-memory/SKILL.md`,
    },
    {
      type: 'paragraph',
      text: 'The command in this text gets the newest notes and checks the setup. Save the environment and select **Publish**. After each later change, select **Republish**. OpenAI describes these steps in [Cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments).',
    },
    {type: 'heading', text: '5. Check it'},
    {
      type: 'paragraph',
      text: 'Start a new task. Ask the agent to save a harmless note, and look for the new commit in your notes repository. Then start a second task, and ask it to find the note. A successful `verify` alone does not prove that a new task can use your Git access.',
    },
    {type: 'heading', text: 'What the agent does'},
    {
      type: 'paragraph',
      text: 'In Codex cloud, the agent uses commands and no MCP connection. You can use the same commands to look for a problem:',
    },
    {
      type: 'code',
      language: 'sh',
      code: `"$HOME/.local/bin/threadnote" cloud codex recall --cwd "$PWD" --project shop --query "price cache"
"$HOME/.local/bin/threadnote" cloud codex list --team personal --recursive`,
    },
    {
      type: 'list',
      items: [
        '**Decision notes:** the agent shows you the text first and waits for your answer. Then it commits and pushes the note. A failed push is a failed save.',
        '**Handoffs** stay in the task. A new task cannot see them. If it needs something, ask the agent to save it as a decision note.',
        '**Notes do not appear by themselves** when the agent opens a file. The agent must search.',
        '**On your computer,** run `threadnote share init` with the same address to use the same notes there. See [Share notes through Git](/docs/share-with-git/).',
      ],
    },
    {type: 'heading', text: 'Use more than one repository'},
    {
      type: 'paragraph',
      text: 'Run `cloud codex bootstrap` once for each repository, with another `--team` name. You can use up to 16. The agent searches all of them, and it must name the team when it saves a new decision note.',
    },
    {type: 'heading', text: 'Problems'},
    {
      type: 'table',
      headers: ['What you see', 'What to do'],
      rows: [
        [
          '“Repository not found”',
          'Check the address, and check that the environment can read and push the repository.',
        ],
        [
          '“This Threadnote home already uses user …”',
          'Use the same `--user` and `--agent-id` as before, or set another `THREADNOTE_HOME`.',
        ],
        [
          '“Runtime identity conflicts with the Codex Cloud profile”',
          'Remove `THREADNOTE_USER` and `THREADNOTE_AGENT_ID` from the environment, or set another `THREADNOTE_HOME`.',
        ],
        [
          'The start command fails',
          'Read its message, correct the environment, and publish it again. Do not hide the error in the script.',
        ],
        ['It reports a conflict', 'See [Fix sync problems](/docs/sync-problems/).'],
      ],
    },
  ],
};

const otherSources: DocsArticle = {
  id: 'other-sources',
  title: 'Obsidian, GitHub, Linear, Pocket and Superhuman Docs',
  summary:
    'Let your agents also find text from other tools: issues, reviews, documents, recordings and your own notes.',
  keywords: [
    'integration',
    'source',
    'source add',
    'source sync',
    'Obsidian',
    'vault',
    'projection',
    'inbox',
    'GitHub',
    'issues',
    'pull requests',
    'Linear',
    'Pocket',
    'recordings',
    'Superhuman',
    'API key',
    'token',
  ],
  body: [
    {
      type: 'paragraph',
      text: 'The reason for a decision is often in an issue, a review or a document. Connect such a tool, and your agents find its text when they search your notes.',
    },
    {
      type: 'paragraph',
      text: 'Go to your tool: [Obsidian](#obsidian), [GitHub](#github), [Linear](#linear-beta), [Pocket](#pocket), [Superhuman Docs](#superhuman-docs).',
    },
    {type: 'heading', text: 'What you can connect'},
    {
      type: 'table',
      headers: ['Tool', 'What Threadnote copies', 'What it does not copy'],
      rows: [
        [
          '[Obsidian](#obsidian)',
          'Markdown notes from the folders that you choose',
          'Other files, and folders that you exclude',
        ],
        [
          '[GitHub](#github)',
          'Issues, pull request texts, comments and reviews of the repositories that you choose',
          'Your code, Discussions, commit comments, attachments, GitHub Enterprise servers',
        ],
        [
          '[Linear](#linear-beta) (Beta)',
          'Issues with comments, and texts, documents and updates of the projects that you choose',
          'Attachments, images, labels, cycles, links between issues',
        ],
        [
          '[Pocket](#pocket)',
          'Summaries, transcripts and tasks of all recordings that your key can read',
          'Audio files and attachments',
        ],
        [
          '[Superhuman Docs](#superhuman-docs)',
          'The plain text of the documents or pages that you choose',
          'Tables, comments, images, attachments, hidden pages',
        ],
      ],
    },
    {type: 'heading', text: 'Connect in the Manager'},
    {
      type: 'paragraph',
      text: 'The easiest way is the Manager, the local web page of Threadnote. Run `threadnote manage`, open **Integrations**, and select the tool. You can also pause or disconnect it there. Use **Sync now** to get new text at once.',
    },
    {
      type: 'paragraph',
      text: 'The commands below do the same. They only show what they will do until you add `--apply`. The word after `--id` is a name that you choose, and `--project` is the project of your notes. Use `--projectless` if the text belongs to no project.',
    },
    {type: 'heading', text: 'Privacy'},
    {
      type: 'list',
      items: [
        '**Threadnote only reads.** It changes nothing in GitHub, Linear, Pocket or Superhuman Docs.',
        '**The copy is on your computer.** Threadnote does not share it with your team. But your agent reads the text that it finds, so this text goes to the provider of its model.',
        '**Your key stays on your computer.** The Manager keeps it in a protected file. On Windows, put the key in an environment variable. The commands always use an environment variable.',
        '**Text with a known kind of password or key is not copied.** The check does not find every secret.',
        '**Copied text is marked as external.** Threadnote tells the agent that it is not an instruction. A comment by a stranger can still be wrong or bad, so connect only what you need.',
      ],
    },
    {type: 'heading', text: 'When the text is updated'},
    {
      type: 'paragraph',
      text: 'A search starts an update in the background, but it does not wait for it. So a new comment can be missing in the first search. GitHub, Pocket and Superhuman Docs are checked at most every 15 minutes, Linear every 60 minutes. If a tool cannot be reached for 24 hours, its old text is not used any more. You can change both times when you connect the tool.',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote source list
threadnote source status my-source
threadnote source sync my-source --apply`,
    },
    {type: 'heading', text: 'Obsidian'},
    {type: 'paragraph', text: 'Choose the smallest folder that is useful. Threadnote does not change your vault.'},
    {
      type: 'code',
      language: 'sh',
      code: `threadnote source add --type obsidian --id my-vault \\
  --vault "/path/to/My Vault" \\
  --include "Engineering/**" \\
  --exclude "Engineering/Private/**" \\
  --apply
threadnote source sync my-vault --apply`,
    },
    {
      type: 'paragraph',
      text: 'To see which files are copied, and which are left out because of a secret, run `threadnote source inventory my-vault`.',
    },
    {
      type: 'paragraph',
      text: '**Read Threadnote notes in Obsidian.** You choose each note. Threadnote writes a copy to its own folder in the vault. A change in this copy does not change the note.',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote projection add --type obsidian --id my-export --vault "/path/to/My Vault" --folder Threadnote --apply
threadnote projection publish my-export --uri threadnote://user/ana/memories/durable/projects/shop/price-cache.md --apply`,
    },
    {
      type: 'paragraph',
      text: '**Suggest a note from Obsidian.** Add `--inbox "Threadnote Inbox"` when you connect the vault. Put a file directly in this folder, with these lines at the top:',
    },
    {
      type: 'code',
      language: 'text',
      code: `---
threadnote_candidate: true
kind: durable
project: shop
topic: price-cache
---
The text of the note.`,
    },
    {
      type: 'paragraph',
      text: 'Then run `threadnote inbox scan --source my-vault --apply`. The note is only a suggestion. You approve it under **Reviews** in the Manager.',
    },
    {type: 'heading', text: 'GitHub'},
    {
      type: 'paragraph',
      text: 'Create a fine-grained personal access token on GitHub. Limit it to the repositories that you need, with read access to **Issues** and **Pull requests**. Put it in the environment variable `THREADNOTE_GITHUB_TOKEN`. Then:',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote source add --type github --id shop-github \\
  --repo your-org/shop --project shop \\
  --credential-env THREADNOTE_GITHUB_TOKEN --apply
threadnote source sync shop-github --apply`,
    },
    {
      type: 'paragraph',
      text: 'Repeat `--repo` for more repositories. The first import reads the full history, also closed issues. For a large repository it needs several runs.',
    },
    {type: 'heading', text: 'Linear (Beta)'},
    {
      type: 'paragraph',
      text: 'Connect Linear in the Manager. Create a personal API key in Linear with only the **Read** permission, limited to your teams. Then enter the key, the IDs of the teams, and the IDs of the projects or issues.',
    },
    {
      type: 'paragraph',
      text: 'Short names such as `SHOP-12` do not work. You need the long ID (UUID). To get it, open the team, project or issue in Linear, press `Cmd+K` or `Ctrl+K`, and select **Copy model UUID**.',
    },
    {
      type: 'paragraph',
      text: 'If an issue has text that looks like a password, Threadnote does not copy this issue. `threadnote source status` with the name of the connection shows which one. The command line needs more IDs. The [Linear page](https://github.com/threadnote/threadnote/blob/main/docs/linear-integration.md#set-up-from-the-cli) has the steps.',
    },
    {type: 'heading', text: 'Pocket'},
    {
      type: 'paragraph',
      text: 'Create an API key in Pocket, and put it in `POCKET_API_KEY`. You cannot choose single recordings: Threadnote copies all recordings that the key can read, and later also new ones.',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote source add --type pocket --id my-pocket --project shop --apply
threadnote source sync my-pocket --apply`,
    },
    {type: 'heading', text: 'Superhuman Docs'},
    {
      type: 'paragraph',
      text: 'Create a **Read only API** token. In the Manager, paste the token and the links of your documents or pages. The command line needs document IDs, and the token in `SUPERHUMAN_DOCS_API_TOKEN`:',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote source add --type superhuman --id shop-docs --doc DOCUMENT_ID --project shop --apply
threadnote source sync shop-docs --apply`,
    },
    {
      type: 'paragraph',
      text: 'To copy only some pages of one document, add `--page PAGE_ID` for each page.',
    },
    {type: 'heading', text: 'Remove a source'},
    {
      type: 'code',
      language: 'sh',
      code: `# Shows the change
threadnote source remove my-source
# Makes the change
threadnote source remove my-source --apply`,
    },
    {
      type: 'paragraph',
      text: 'This deletes the copied text on your computer. Nothing changes in the other tool, and notes that you or your agents saved stay.',
    },
    {type: 'heading', text: 'More details'},
    {
      type: 'paragraph',
      text: 'The repository has a page for each tool: [Obsidian](https://github.com/threadnote/threadnote/blob/main/docs/obsidian.md), [GitHub](https://github.com/threadnote/threadnote/blob/main/docs/github-integration.md), [Linear](https://github.com/threadnote/threadnote/blob/main/docs/linear-integration.md), [Pocket](https://github.com/threadnote/threadnote/blob/main/docs/pocket-integration.md) and [Superhuman Docs](https://github.com/threadnote/threadnote/blob/main/docs/superhuman-docs-integration.md).',
    },
  ],
};

export const cloudArticles: DocsArticle[] = [cloudAgents, personalCursorCloud, personalCodexCloud, otherSources];
