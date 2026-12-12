import type {DocsArticle} from './docsTypes.js';

export const upgradeFromThreadnote5DocsArticle: DocsArticle = {
  id: 'upgrade-from-5',
  title: 'Upgrade from Threadnote 5',
  summary:
    'Update in place, keep your data and agent connections, and learn the 6.0 changes: a smaller default toolset, faster graph indexing and Context Brief first.',
  keywords: [
    'upgrade from 5',
    'Threadnote 5.x',
    'upgrade to 6',
    'toolset',
    'coding toolset',
    'dev skills',
    'wait-vectors',
  ],
  body: [
    {
      type: 'paragraph',
      text: 'Threadnote 6 is an in-place upgrade for 5.x users. Your memories, resources, team shares, verified models, code graphs and registered agent connections stay in `~/.threadnote`. You do not need to run setup again or recreate your MCP configuration.',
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

# Confirm that local data and integrations are healthy:
threadnote doctor`,
    },
    {
      type: 'paragraph',
      text: 'The update verifies the release, activates it atomically and repairs Threadnote-owned agent integrations. Restart your agent host after the update so that it loads the new tool list and instructions.',
    },
    {
      type: 'heading',
      text: 'Smaller default toolset',
    },
    {
      type: 'list',
      items: [
        'A new agent install uses the `coding` toolset: Context Brief, the code-graph tools, and memory recall, read and write. It gives the agent less to read on every turn.',
        'The `core` toolset adds lifecycle, review, publication, workflow and more semantic tools. The `full` toolset adds maintenance tools and is the only toolset with the Obsidian tools.',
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
      text: 'Graph indexing returns sooner',
    },
    {
      type: 'paragraph',
      text: '`threadnote graph index` now returns when the structural graph is ready. Symbol, dependency and impact queries work from that point. Embedding vectors for semantic graph search continue in the background; `threadnote graph status` shows their progress. Add `--wait-vectors` when a script must wait for the vectors, or `--no-vectors` to skip them.',
    },
    {
      type: 'heading',
      text: 'Context Brief is the first step',
    },
    {
      type: 'paragraph',
      text: 'The updated agent instructions start every reported problem or change request with `context_brief`, before repository search. In Claude Code, the tool is always loaded, so the agent can call it without a tool search. Agents then use the skills for deeper context, current code relationships and memory closeout.',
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
