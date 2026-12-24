import {CONTEXT_BRIEF_MODES, type ContextBriefMode} from '@threadnote/context/types';
import {Array as EffectArray} from 'effect';
import React, {createContext, useContext} from 'react';
import {ManagerLiveProjectScope} from './live/provider.js';
import type {StateResponse} from './ui/contracts.js';

/** The default applies only to a view that is rendered without the shell. */
const CodeGraphContext = createContext(true);

/** True while this Threadnote home has the code graph on. A view shows no graph control or wording otherwise. */
export function useCodeGraph(): boolean {
  return useContext(CodeGraphContext);
}

/** What the shell knows about this home. The graph stays hidden until the runtime reports the setting. */
export function ManagerRuntimeScope(props: {
  readonly projects: readonly string[] | undefined;
  readonly state: StateResponse | undefined;
  readonly children: React.ReactNode;
}): React.ReactElement {
  return (
    <CodeGraphContext.Provider value={props.state !== undefined && props.state.codeGraph !== false}>
      <ManagerLiveProjectScope projects={props.projects}>{props.children}</ManagerLiveProjectScope>
    </CodeGraphContext.Provider>
  );
}

/** Trace and impact read only the graph. Without it, locate does the same as brief. */
export function briefModes(codeGraph: boolean): readonly ContextBriefMode[] {
  return codeGraph
    ? CONTEXT_BRIEF_MODES
    : EffectArray.filter(CONTEXT_BRIEF_MODES, mode => mode !== 'trace' && mode !== 'impact' && mode !== 'locate');
}
