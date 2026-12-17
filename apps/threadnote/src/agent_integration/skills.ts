import {Array as EffectArray} from 'effect';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';

export const CODE_GRAPH_SKILL = 'threadnote-code-graph';

export const AGENT_SKILLS = ['threadnote-context', CODE_GRAPH_SKILL, 'threadnote-memory', 'threadnote-health'] as const;

export const CURSOR_CLOUD_PERSONAL_AGENT_SKILLS = ['threadnote-context', 'threadnote-memory'] as const;

export const CODEX_CLOUD_PERSONAL_AGENT_SKILLS = ['threadnote-context', 'threadnote-memory', CODE_GRAPH_SKILL] as const;

/** The code graph skill is installed only while the graph is on. */
export const enabledAgentSkills = (
  config: Pick<RuntimeConfig, 'codeGraph'>,
  skills: readonly string[],
): readonly string[] =>
  codeGraphEnabled(config) ? skills : EffectArray.filter(skills, skill => skill !== CODE_GRAPH_SKILL);
