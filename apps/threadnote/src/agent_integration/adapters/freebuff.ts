import {defineJsonAgentAdapter} from '../surfaces.js';

/**
 * Freebuff CLI and Desktop share ~/.agents/mcp.json (trusted home config) and
 * project .agents/mcp.json. Skills load from .agents/skills; there is no global
 * instruction file, so only repository AGENTS.md/CLAUDE.md guidance is imported.
 */
export const freebuffAdapter = defineJsonAgentAdapter(
  'freebuff',
  {
    root: '.agents',
    mcpFile: 'mcp.json',
    container: 'mcpServers',
    skillRoot: 'shared',
  },
  {
    importMode: 'first-existing',
    importPaths: ['AGENTS.md', 'CLAUDE.md'],
    projection: {relativePath: 'AGENTS.md'},
  },
);
