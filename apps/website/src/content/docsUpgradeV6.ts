import type {DocsArticle} from './docsTypes.js';

export const upgradeFromThreadnote5DocsArticle: DocsArticle = {
  id: 'upgrade-from-5',
  title: 'Upgrade from Threadnote 5',
  summary:
    'Update in place and keep your data and agent connections. Learn what changes in 6.0: memory first, an optional code graph, workflow records outside memory, and the way back to 5.x.',
  keywords: [
    'upgrade from 5',
    'Threadnote 5.x',
    'upgrade to 6',
    'toolset',
    'coding toolset',
    'dev skills',
    'code graph off',
    'workflow records',
    'downgrade',
    'go back',
  ],
  body: [
    {
      type: 'paragraph',
      text: 'Threadnote 6 is an in-place upgrade for 5.x users. Your memories, resources, team shares, verified models, code graph indexes and registered agent connections stay in `~/.threadnote`. You do not need to run setup again or recreate your MCP configuration.',
    },
    {
      type: 'heading',
      text: 'The short version',
    },
    {
      type: 'code',
      language: 'sh',
      code: `# Check what is available without installing it:
threadnote update --check

# Install the latest stable release:
threadnote update

# Or install the newest beta:
threadnote update --beta

# Confirm that local data and integrations are healthy:
threadnote doctor`,
    },
    {
      type: 'paragraph',
      text: 'The update verifies the release, activates it atomically and repairs Threadnote-owned agent integrations. The installer script also works over an existing 5.x installation: it updates the instructions, skills and hooks of your connected agents. Restart your agent host after the update so that it loads the new tool list and instructions.',
    },
    {
      type: 'heading',
      text: 'The code graph is off by default',
    },
    {
      type: 'paragraph',
      text: 'Threadnote 6 puts memory first. The code graph is optional and off, so agents get no graph tools, no graph skill and no graph instructions, and nothing builds an index in the background. If your home has an index, the update tells you this one time. Threadnote keeps the index. Run `threadnote graph enable` to turn the graph on and `threadnote graph disable` to turn it off, then restart your agent hosts.',
    },
    {
      type: 'heading',
      text: 'Workflow records move out of memory',
    },
    {
      type: 'paragraph',
      text: 'Development workflows saved internal records next to your memories. The update offers to move them into their own folder, so that recall and health checks read only your notes. It deletes nothing, and the `threadnote://` addresses stay the same. `threadnote update --yes` moves them without a question. An automatic background update does not move them, because agents can still use them; it sends a notification instead.',
    },
    {
      type: 'paragraph',
      text: 'Without a terminal for the question, for example with `curl … | sh`, Threadnote prints the command instead. Until you move the records, Threadnote 6 reads them in both places and `threadnote doctor` shows a warning.',
    },
    {
      type: 'code',
      language: 'sh',
      code: `# Show the counts:
threadnote migrate-workflow-records

# Move the records:
threadnote migrate-workflow-records --apply`,
    },
    {
      type: 'heading',
      text: 'Smaller default toolset',
    },
    {
      type: 'list',
      items: [
        'A new agent install uses the `coding` toolset: Context Brief, and memory recall, read and write. It gives the agent less to read on every turn.',
        'The `core` toolset adds lifecycle, review, publication and workflow tools. The `full` toolset adds maintenance tools and is the only toolset with the Obsidian tools.',
        'An existing connection keeps the toolset that its install recorded. If an agent lacks a tool it used in 5.x, reinstall its connection with `--toolset core` or `--toolset full`.',
        'To change a toolset, run `threadnote mcp-install <agent> --toolset coding|core|full`, read the preview, then add `--apply`.',
      ],
    },
    {
      type: 'heading',
      text: 'Development workflows are opt-in',
    },
    {
      type: 'paragraph',
      text: 'The `dev-spec`, `dev-plan`, `dev-cycle` and `watch-pr` skills install only on request. Pass `--dev-skills` to `setup`, `agents install` or `mcp-install`. It also selects the `core` toolset, because the workflows use its tools. `threadnote dev-skills install` installs only the skills and does not change the toolset.',
    },
    {
      type: 'paragraph',
      text: 'Threadnote records each workflow installation in a dev-skills registry under `~/.threadnote`. `threadnote dev-skills list` shows the supported hosts and scopes, and `threadnote dev-skills status` shows what is installed. `threadnote update` refreshes the enabled installations with the new release. Setup without `--dev-skills` keeps an enabled installation for the same agent current and does not add a new one.',
    },
    {
      type: 'heading',
      text: 'Context Brief is the first step',
    },
    {
      type: 'paragraph',
      text: 'The updated agent instructions start every reported problem or change request with `context_brief`, before repository search. In Claude Code, the tool is always loaded, so the agent can call it without a tool search. Agents then use the skills for deeper context and memory closeout. `threadnote install`, `threadnote update` and `mcp-install` also add the Threadnote hooks to connected agents; add `--no-hooks` to the install commands to keep them out.',
    },
    {
      type: 'heading',
      text: 'Go back to 5.x',
    },
    {
      type: 'paragraph',
      text: 'Close your agents first. From a 6.0 beta, run `threadnote update --stable` while the newest stable release is 5.x. Your notes, shares and agent connections stay. Threadnote moves the workflow records back first, because 5.x finds them only next to your memories. If they cannot move, the update stops and version 6 stays active.',
    },
    {
      type: 'paragraph',
      text: 'After the stable 6.0 release, `threadnote update` does not install an older version. Move the records back yourself, turn off automatic updates so that 5.x does not update to 6 again, then install the 5.x version that you want:',
    },
    {
      type: 'code',
      language: 'sh',
      code: `threadnote migrate-workflow-records --undo --apply
threadnote update --auto off
curl -fsSL https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.sh | THREADNOTE_VERSION=5.5.2 sh
threadnote repair`,
    },
    {
      type: 'heading',
      text: 'What you should not do',
    },
    {
      type: 'list',
      items: [
        'Do not delete or rename `~/.threadnote`. It contains your canonical data and upgrade receipts.',
        'Do not run `threadnote migrate` for the 5.x to 6 upgrade. Run it only when Threadnote detects migration work and asks you to.',
      ],
    },
  ],
};
