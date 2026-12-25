import type {DocsArticle} from '../docsTypes.js';

const shareWithGit: DocsArticle = {
  id: 'share-with-git',
  title: 'Share notes through Git',
  summary: 'Give selected notes to your teammates and their agents through a Git repository that your team owns.',
  keywords: [
    'team',
    'share init',
    'share publish',
    'publish',
    'teammate',
    'read-only',
    'secret scan',
    'redact',
    'preview',
    'skills',
    'publish-artifact',
    'install-artifacts',
    'share propose',
    'share materialize',
    'pull request',
  ],
  body: [
    {
      type: 'paragraph',
      text: 'Share a decision once, and the agents of your teammates can find it. Threadnote uses a normal Git repository for this, so you need no server and no Threadnote account.',
    },
    {type: 'heading', text: '1. Connect a repository'},
    {
      type: 'paragraph',
      text: 'Create a private repository for the notes on your Git host. It can be empty. Do not use the repository of your code. Then connect it:',
    },
    {type: 'code', language: 'sh', code: 'threadnote share init git@github.com:your-org/team-notes.git'},
    {
      type: 'paragraph',
      text: 'Threadnote uses the Git access that your computer already has. Each person who can read the repository can read all notes in it.',
    },
    {type: 'heading', text: '2. Look at what you will share'},
    {
      type: 'paragraph',
      text: 'You share one note at a time. Search for it to get its address:',
    },
    {type: 'code', language: 'sh', code: 'threadnote recall --query "price cache"'},
    {type: 'paragraph', text: 'Then show the exact text that your team will get. This command shares nothing:'},
    {
      type: 'code',
      language: 'sh',
      code: 'threadnote share publish threadnote://user/ana/memories/durable/projects/shop/price-cache.md --preview',
    },
    {type: 'heading', text: '3. Share the note'},
    {
      type: 'paragraph',
      text: 'Run the same command without `--preview`. This pushes the note at once. The shared note replaces your private note.',
    },
    {
      type: 'code',
      language: 'sh',
      code: 'threadnote share publish threadnote://user/ana/memories/durable/projects/shop/price-cache.md',
    },
    {
      type: 'paragraph',
      text: 'The command prints a line that starts with `Link for teammates:`. Send this link to your team: it opens the note for each member. Your old address also continues to work. If the repository has newer notes, Threadnote gets them first and tries again. If the push fails, your private note stays.',
    },
    {
      type: 'paragraph',
      text: 'You can do the same without commands. Run `threadnote manage`, open **Library**, and select **Publish…** in the menu of the note.',
    },
    {type: 'heading', text: '4. Connect a teammate'},
    {
      type: 'paragraph',
      text: 'Your teammate [installs Threadnote](/docs/installation/), [connects an agent](/docs/connect-an-agent/), and runs the command from step 1 with the same address. The notes are there at once. To check it, your teammate can search for your note. Team sharing is not fully tested on Windows.',
    },
    {type: 'heading', text: 'What you can share'},
    {
      type: 'table',
      headers: ['Note', 'Can you share it?'],
      rows: [
        ['An active decision note', 'Yes, when you choose it'],
        ['A handoff (the status of a task)', 'No, never through Git'],
        ['A note of the kind `preference` or `incident`', 'No'],
        ['An archived note', 'No'],
        [
          'A note with a link to a file',
          'Yes, if the file was committed when you saved the note, and the code repository has a Git remote',
        ],
      ],
    },
    {
      type: 'paragraph',
      text: 'On a [team server](/docs/team-memory-server/), its agents can read the handoffs that are saved there. Handoffs on your computer do not go to the server.',
    },
    {
      type: 'paragraph',
      text: 'Threadnote tells agents to ask you before they share a private note. After that, the note belongs to the team: when your agent changes a shared note, Threadnote pushes the change at once.',
    },
    {type: 'heading', text: 'The check for passwords and keys'},
    {
      type: 'paragraph',
      text: 'Before a note goes to the team, Threadnote looks for known kinds of secrets: for example private keys, tokens of services such as GitHub, AWS and Slack, web addresses with a password, and lines or table rows such as `password: <value>`. If it finds one, it stops. You must remove the secret from the note.',
    },
    {
      type: 'paragraph',
      text: 'It also stops at paths of your computer, such as `/Users/ana/logs`. Add `--redact` to replace them with `<local-path>`.',
    },
    {
      type: 'warning',
      text: 'The check finds only patterns that it knows. It does not find a password in a normal sentence, a password without a digit, a short password, a customer name or private data. It also does not check a file that you change by hand in the local copy of the team repository, and `threadnote share sync` pushes that file. Read the text before you share it. A shared note stays in the Git history after you remove it. If you shared a secret, first make it invalid.',
    },
    {type: 'heading', text: 'When teammates get a note'},
    {
      type: 'list',
      items: [
        '**While an agent is open:** Threadnote asks the Git host for changes when the session starts, and then every 5 minutes.',
        '**At a search:** new notes are added in the background. If the last check is more than 5 minutes old, Threadnote also checks again. The first search can thus still show the old state.',
        '**Now:** run `threadnote share sync`.',
      ],
    },
    {
      type: 'paragraph',
      text: 'If an automatic sync does not finish, your agent and the command line show a warning, and `threadnote doctor` shows it until a sync works. Then see [Fix sync problems and remove shared notes](/docs/sync-problems/).',
    },
    {type: 'heading', text: 'Read notes without sharing any'},
    {
      type: 'paragraph',
      text: 'With a read-only connection, Threadnote gets the notes of the team but never pushes:',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote share init git@github.com:your-org/team-notes.git --read-only

# Change an existing connection
threadnote share set-access --mode read-only
threadnote share set-access --mode read-write`,
    },
    {
      type: 'paragraph',
      text: 'This setting applies only to Threadnote on this computer. To really prevent a push, also set the rights on your Git host.',
    },
    {type: 'heading', text: 'Use more than one team'},
    {
      type: 'paragraph',
      text: 'Give each repository a name with `--team`. Without a name, it is `default`. Use the same option when you share a note.',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote share init git@github.com:your-org/mobile-notes.git --team mobile
threadnote share list`,
    },
    {type: 'heading', text: 'Share a plan'},
    {
      type: 'paragraph',
      text: 'With the optional development workflows, you can give an approved plan to another person, who then starts the work from it. See [Give a plan to a teammate](/docs/development-workflows/#give-a-plan-to-a-teammate).',
    },
    {type: 'heading', text: 'Share a skill'},
    {
      type: 'paragraph',
      text: 'A skill is a file with instructions for an agent. You can share skills of Claude Code, Codex and Grok Build (Cursor), and commands of Claude Code. For Grok Build, the command still uses the old name: `--agent cursor`.',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote share publish-artifact ~/.claude/skills/release/SKILL.md --agent claude --preview
threadnote share publish-artifact ~/.claude/skills/release/SKILL.md --agent claude`,
    },
    {type: 'paragraph', text: 'A teammate first looks at the list, and then installs the skills:'},
    {
      type: 'code',
      language: 'sh',
      code: `threadnote share install-artifacts --agent claude
threadnote share install-artifacts --agent claude --apply`,
    },
    {
      type: 'paragraph',
      text: 'Then start a new session. In Claude Code, a shared skill has the word `threadnote` before its name, for example `/threadnote:release`. This needs Claude Code 2.1.157 or later.',
    },
    {
      type: 'paragraph',
      text: 'The skill is in `~/.claude/skills/threadnote/<team>/<skill>/`. To remove it, delete this folder. `threadnote uninstall` and `threadnote share remove` keep the files of installed skills. The [technical guide for sharing](https://github.com/threadnote/threadnote/blob/main/docs/share.md) has the folders of the other agents.',
    },
    {
      type: 'warning',
      text: 'The check for passwords and keys does not read the text of skills and commands. Look for secrets yourself. Also read a skill of another person before you install it, because your agent follows it.',
    },
    {type: 'heading', text: 'Use a pull request for each note'},
    {
      type: 'paragraph',
      text: '`threadnote share publish` pushes directly. If your team wants a pull request, use this way. It works only for [suggested notes](/docs/keep-notes-current/#review-suggested-notes) that you approved. Ask your agent for the review ID, and show the review:',
    },
    {type: 'code', language: 'sh', code: 'threadnote closeout preview --review-id review-4cf1f0d34e9e06eb'},
    {type: 'paragraph', text: 'The first lines have the three values for the next command:'},
    {
      type: 'code',
      language: 'text',
      code: `Knowledge delta for review-4cf1f0d34e9e06eb (revision 2)

review-4cf1f0d34e9e06eb-1: decision-or-invariant (applied)`,
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote share propose --review-id review-4cf1f0d34e9e06eb --revision 2 \\
  --candidate-id review-4cf1f0d34e9e06eb-1 --approved --output ./note-proposal.json

# Shows the branch, changes nothing
threadnote share materialize --proposal ./note-proposal.json
# Makes the branch and one commit on your computer
threadnote share materialize --proposal ./note-proposal.json --apply`,
    },
    {
      type: 'paragraph',
      text: 'The output has the name of the branch. `threadnote share list` shows the folder of the repository as `worktree`. Push the branch from there, and open the pull request on your Git host.',
    },
  ],
};

const syncProblems: DocsArticle = {
  id: 'sync-problems',
  title: 'Fix sync problems and remove shared notes',
  summary: 'Repair a stopped sync, take a shared note back, and rename, move or remove a team connection.',
  keywords: [
    'conflict',
    'share conflicts',
    'share conflict resolve',
    'rebase',
    'share sync',
    'share status',
    'purge',
    'history',
    'unpublish',
    'rename',
    'remove team',
    'set-url',
    'move repository',
  ],
  body: [
    {
      type: 'paragraph',
      text: 'This page helps when shared notes do not arrive, or when you want to take a note or a team away. Threadnote stops when it is not sure. It does not silently replace the text of one person with the text of another.',
    },
    {type: 'heading', text: 'Start here'},
    {
      type: 'code',
      language: 'sh',
      code: `threadnote share status
threadnote share sync`,
    },
    {
      type: 'paragraph',
      text: '`status` shows the address, your access and the difference from the Git host. `sync` gets new notes, and pushes your own changes. If it stops, it tells you why. Most causes are below. With more than one team, add `--team` and the name.',
    },
    {type: 'heading', text: 'Git reports a conflict'},
    {
      type: 'paragraph',
      text: 'When two people change different parts of one note, `sync` combines both changes. When they change the same text, it stops. The message names the files and a folder, and says that a rebase is in progress. This means that Git waits for your decision. Use the folder from the message:',
    },
    {
      type: 'code',
      language: 'sh',
      code: `cd ~/.threadnote/share/worktrees/default
git status`,
    },
    {
      type: 'list',
      items: [
        '**1. Open each file** that Git lists under “both modified”.',
        '**2. Keep the correct text**, and delete the lines that start with `<<<<<<<`, `=======` and `>>>>>>>`.',
        '**3. Finish** with the commands below.',
      ],
    },
    {
      type: 'code',
      language: 'sh',
      code: `git add -A
git -c core.editor=true rebase --continue
threadnote share sync`,
    },
    {
      type: 'paragraph',
      text: 'To stop and think first, run `git rebase --abort`. Your change stays in this folder, and the next sync tries again.',
    },
    {type: 'heading', text: 'Threadnote reports a conflict'},
    {
      type: 'paragraph',
      text: 'Sometimes Git is fine, but the note on your computer is different from the note in the repository. Then Threadnote keeps a list:',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote share conflicts
threadnote share conflict show CONFLICT_ID`,
    },
    {type: 'paragraph', text: 'Look at both texts, and use one of these commands:'},
    {
      type: 'code',
      language: 'sh',
      code: `# Keep the text of the team
threadnote share conflict resolve CONFLICT_ID --take shared

# Keep your text and push it to the team
threadnote share conflict resolve CONFLICT_ID --take local

# Use a file in which you combined both texts
threadnote share conflict resolve CONFLICT_ID --from-file merged.md`,
    },
    {
      type: 'paragraph',
      text: 'Threadnote makes a backup before it changes anything. If a Git rebase is still open, finish it first.',
    },
    {type: 'heading', text: 'The sync says that the history changed'},
    {
      type: 'paragraph',
      text: 'There are two possible reasons. Run `threadnote share sync`, and read what it says.',
    },
    {
      type: 'paragraph',
      text: '**A note was deleted from the full Git history,** for example because it had a password. The operator of a [team memory server](/docs/team-memory-server/) can do this, and it leaves a record in the repository. The sync then removes the deleted notes and keeps your other changes.',
    },
    {
      type: 'list',
      items: [
        'It names the notes that it removes. It also names copies that it cannot remove, for example in other branches. Delete those yourself.',
        'Everybody must use Threadnote 6.0.0 or later. An older version can push the deleted text back.',
        'Never delete or change the file `.threadnote-purge-tombstones.json` in the repository. It is the record of the deleted notes.',
      ],
    },
    {
      type: 'paragraph',
      text: '**Somebody replaced the history without such a record,** for example with a forced push. The sync then stops, names the missing notes and removes nothing. First ask your team if this was a mistake. If it was, the sync can often show a command that puts the notes back. Only if the notes must go, accept the new history. This removes the notes from your computer. Threadnote normally keeps a copy first and prints its folder. If a text must go, for example a password, delete that copy too. If the sync says that the record is damaged or gone, it keeps no copy. Then ask the operator of the server first. To accept the new history, run:',
    },
    {type: 'code', language: 'sh', code: 'threadnote share sync --team default --accept-rewrite'},
    {
      type: 'paragraph',
      text: 'The [technical guide for sharing](https://github.com/threadnote/threadnote/blob/main/docs/share.md#after-a-purge-on-the-team-memory-server) has all cases.',
    },
    {type: 'heading', text: 'Take a shared note back'},
    {type: 'paragraph', text: 'This removes the note from the team repository and makes it private again:'},
    {
      type: 'code',
      language: 'sh',
      code: `# Shows the changes
threadnote share unpublish threadnote://user/ana/memories/shared/default/durable/projects/shop/price-cache.md --dry-run
# Makes the changes
threadnote share unpublish threadnote://user/ana/memories/shared/default/durable/projects/shop/price-cache.md`,
    },
    {
      type: 'warning',
      text: 'The old text stays in the Git history, and teammates can have copies. If the note had a password or a key, first make this password or key invalid.',
    },
    {type: 'heading', text: 'Rename a team'},
    {type: 'paragraph', text: 'The name is only on your computer. Your teammates do not see the change.'},
    {type: 'code', language: 'sh', code: 'threadnote share rename --team default --to shop'},
    {type: 'heading', text: 'The repository has a new address'},
    {type: 'code', language: 'sh', code: 'threadnote share set-url git@github.com:your-org/new-team-notes.git'},
    {
      type: 'paragraph',
      text: 'The new repository must already have the history of the old one. If it does not, Threadnote changes nothing and shows the Git commands that copy it. Each teammate runs `set-url` too.',
    },
    {type: 'heading', text: 'Remove a team from your computer'},
    {
      type: 'code',
      language: 'sh',
      code: `# Shows the changes
threadnote share remove --team default --preserve-local --dry-run
# Makes the changes
threadnote share remove --team default --preserve-local`,
    },
    {
      type: 'paragraph',
      text: 'With `--preserve-local`, you keep a private copy of each shared note. Without it, the shared notes are removed from your computer. If the local copy has commits that are not pushed, the command stops. Run `threadnote share sync` first. If Git cannot show that all notes are pushed, for example after you changed a file by hand, the command first copies the notes and prints the folder. In both cases, the repository on the Git host and the notes of your teammates stay.',
    },
  ],
};

const teamMemoryServer: DocsArticle = {
  id: 'team-memory-server',
  title: 'Run a team memory server',
  summary: 'Let agents in the cloud search the notes of your team without an installation of Threadnote.',
  keywords: [
    'server',
    'serve',
    'self-hosted',
    'organization',
    'operator',
    'kubernetes',
    'container',
    'S3',
    'GitHub App',
    'proposal',
    'remoteWrites',
    'remoteProposals',
    'bearer token',
    'sign-in',
    'identity',
    'gateway',
  ],
  body: [
    {
      type: 'paragraph',
      text: 'The team memory server gives your shared notes to agents that have no Threadnote installation, such as agents in the cloud. You run it yourself. The notes stay in the Git repositories that your team already uses.',
    },
    {type: 'heading', text: 'Do you need it?'},
    {
      type: 'table',
      headers: ['Your situation', 'Use'],
      rows: [
        ['People work with agents on their own computers', '[Git only](/docs/share-with-git/)'],
        ['One person uses a few cloud agents', '[A personal cloud setup](/docs/cloud-agents/)'],
        ['Many cloud agents need the notes of the team', 'The server'],
        ['Each person needs different rights', 'The server, with your sign-in system'],
        ['A person must approve each note that a cloud agent writes', 'The server, with proposals'],
      ],
    },
    {
      type: 'paragraph',
      text: 'People who work on their own computer do not need the server. They continue to use the same Git repositories.',
    },
    {type: 'heading', text: 'What the operator needs'},
    {
      type: 'list',
      items: [
        '**A place for one container**, for example Kubernetes, with a disk that can be written.',
        '**A bucket for files** with the S3 interface, and an access key for it. The server keeps its change list and copies of its search data there.',
        '**A GitHub App** that can write contents, only in the repositories with shared notes. A job must renew its token, because a token is valid for one hour.',
        '**A connection for the agents:** an MCP gateway, or an agent that can call a remote MCP server. MCP is the connection between an agent and its tools.',
      ],
    },
    {type: 'heading', text: 'First start'},
    {
      type: 'paragraph',
      text: '**1. Build the image.** Use the Dockerfile in the [Threadnote repository](https://github.com/threadnote/threadnote/tree/main/deploy/team-memory). You need the version of a release, its checksum, and the name and user number of your GitHub App.',
    },
    {
      type: 'code',
      language: 'sh',
      code: `docker build -f deploy/team-memory/Dockerfile \\
  --build-arg THREADNOTE_VERSION=VERSION \\
  --build-arg THREADNOTE_RELEASE_SHA256=CHECKSUM \\
  --build-arg THREADNOTE_GIT_APP_SLUG=APP_NAME \\
  --build-arg THREADNOTE_GIT_APP_ID=BOT_USER_ID \\
  -t your-registry/threadnote-team-memory:VERSION .`,
    },
    {
      type: 'paragraph',
      text: '**2. Write the settings.** Mount this file as `/etc/threadnote/team-memory/config.json`. Each entry in `shares` is one Git repository with notes.',
    },
    {
      type: 'code',
      language: 'json',
      code: `{
  "version": 1,
  "bearerTokens": [
    {"label": "agents", "tokenFile": "/var/run/secrets/threadnote/bearer/agents"}
  ],
  "objectStore": {"bucket": "your-bucket", "prefix": "team-memory", "region": "eu-central-1"},
  "shares": [
    {"id": "shop", "remote": "https://github.com/your-org/team-notes.git"}
  ]
}`,
    },
    {
      type: 'paragraph',
      text: '**3. Add the secrets.** The server reads the S3 access key from environment variables, and the agent token and the Git token from files. The [operator guide](https://github.com/threadnote/threadnote/blob/main/docs/team-memory-server.md#git-credentials-and-token-rotation) has the paths and the rotation.',
    },
    {
      type: 'paragraph',
      text: '**4. Start one container, and check it.** `/readyz` answers with status 200 when each repository is ready. If it answers 503, the server log names the cause.',
    },
    {type: 'heading', text: 'Connect an agent'},
    {
      type: 'paragraph',
      text: 'Add one entry with the name `threadnote` to your MCP gateway or agent. It has the address of the server with the path `/mcp`, and it sends the agent token as a bearer token. The container listens on port 8080 without encryption, so put your own HTTPS address in front of it.',
    },
    {
      type: 'paragraph',
      text: 'The agent gets five tools: search, read, list and save notes, and check the result of a save. For Grok Build (Cursor), the Threadnote plugin also has a skill that explains these tools to the agent. For another agent, put a short rule in the `AGENTS.md` of your code repository. The operator guide has [a text that you can copy](https://github.com/threadnote/threadnote/blob/main/docs/team-memory-server.md#memories-of-a-file).',
    },
    {type: 'heading', text: 'Decide who can write'},
    {
      type: 'paragraph',
      text: 'At first, agents can read shared notes and save handoffs. They cannot save decision notes. You turn this on for each repository, with one of these keys in its `shares` entry:',
    },
    {
      type: 'table',
      headers: ['Key', 'What happens when an agent saves a decision'],
      rows: [
        ['No key (default)', 'The server refuses it'],
        ['`"remoteProposals": true`', 'The server makes a proposal, and a person decides'],
        ['`"remoteWrites": true`', 'The server writes the note directly'],
      ],
    },
    {
      type: 'paragraph',
      text: 'You can also limit a token. With `"writes": false` it can only read. With `"writes": "propose"` it can read and propose.',
    },
    {
      type: 'warning',
      text: 'All handoffs from the server are in one place. Each agent token can read them, also handoffs about other repositories. They are on the disk of the server and in the bucket, not in Git.',
    },
    {type: 'heading', text: 'Approve proposals'},
    {
      type: 'list',
      items: [
        '**1. The agent saves a note.** The server puts it on a new Git branch. The name starts with `threadnote/proposal/`, and the agent tells you this name.',
        '**2. You open a pull request** from this branch on GitHub. The server does not open it for you.',
        '**3. You merge it.** The server looks for changes every 10 minutes. Then agents can find the note, and the server deletes the branch.',
        '**To refuse it,** close the pull request and delete the branch.',
      ],
    },
    {
      type: 'paragraph',
      text: 'The rules of your Git host decide who can merge. Protect the main branch before you turn on proposals. A repository can have 100 open proposals.',
    },
    {type: 'heading', text: 'Give each person their own rights'},
    {
      type: 'paragraph',
      text: 'A token in the settings is for a group, so the server does not know the person. If you need this, connect your sign-in system with the `identity` and `people` settings. Then you give each person the right to read, propose or write for each repository, and a separate right for handoffs. A person without an entry gets no access. We did not test this with a real sign-in system yet.',
    },
    {
      type: 'paragraph',
      text: 'The [operator guide](https://github.com/threadnote/threadnote/blob/main/docs/team-memory-server.md#personal-identity) describes the keys and the rules for the tokens.',
    },
    {type: 'heading', text: 'After the start'},
    {
      type: 'paragraph',
      text: 'A note that your team shares or merges can need 10 minutes to reach the agents of the server. To make this faster, add a GitHub webhook. See [the steps](https://github.com/threadnote/threadnote/blob/main/docs/team-memory-server.md#refresh-of-a-share).',
    },
    {
      type: 'paragraph',
      text: 'The [operator guide](https://github.com/threadnote/threadnote/blob/main/docs/team-memory-server.md) also describes alerts, updates, recovery, more than one container, and how to delete a note from the full history.',
    },
    {
      type: 'note',
      text: 'This server replaces the older organization memory service, which is not in Threadnote 6.0.0. There is no automatic move. Read [what you can take over](https://github.com/threadnote/threadnote/blob/main/docs/team-memory-server.md#from-the-organization-memory-service).',
    },
  ],
};

export const teamArticles: DocsArticle[] = [shareWithGit, syncProblems, teamMemoryServer];
