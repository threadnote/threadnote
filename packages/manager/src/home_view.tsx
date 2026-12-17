import {useCodeGraph} from './code_graph_setting.js';
import {isHomeResponse} from './api/response_guards.js';
import {Array as EffectArray} from 'effect';
import {FileText, HeartPulse, ListChecks, ScanText, Pencil, Blocks} from 'lucide-react';
import React, {useEffect, useState} from 'react';
import type {ManagerHomeLane} from './home.js';
import {MemoryDetailModal} from './detail_modal.js';
import {api} from './ui/support.js';
import {useManagerLiveQuery} from './live/provider.js';
import {Option as EffectOption} from 'effect';

interface HomeResponse {
  readonly stats?: {
    readonly memories?: number;
    readonly coverage?: string;
    readonly scanned?: number;
    readonly pending?: number;
    readonly outcomes?: number;
    readonly decisionMemories?: number;
    readonly healthCoverage?: string;
  };
  readonly handoffs: readonly {
    readonly timestamp: string;
    readonly topic?: string;
    readonly project?: string;
    readonly uri: string;
  }[];
  readonly lanes: readonly ManagerHomeLane[];
  readonly project: string;
  readonly version: 1;
}

export function ManagerHomePanel({
  onOpen,
  onProjectChange,
  onOpenMemory,
  onNewMemory,
  showProjectSelector = true,
  project,
  projects,
}: {
  readonly onOpen: (target: 'context' | 'context-health' | 'memory' | 'reviews' | 'worksets') => void;
  readonly onOpenMemory?: (uri: string) => void;
  readonly showProjectSelector?: boolean;
  readonly onNewMemory?: () => void;
  readonly onProjectChange: (project: string) => void;
  readonly project: string;
  readonly projects: readonly string[];
}): React.ReactElement {
  const codeGraph = useCodeGraph();
  const [handoff, setHandoff] = useState<{uri: string; topic?: string}>();
  useEffect(() => setHandoff(undefined), [project]);
  const [home, setHome] = useState<HomeResponse | undefined>();
  const [generation, setGeneration] = useState(0);
  const previousGeneration = React.useRef(0);
  const live = useManagerLiveQuery<HomeResponse>(
    project ? {topic: 'home', project} : {topic: 'home', scope: 'account'},
    'home',
    signal =>
      api<HomeResponse>(
        `/api/home?project=${encodeURIComponent(project)}`,
        undefined,
        {
          signal,
          timeoutMilliseconds: 8_000,
        },
        isHomeResponse,
      ),
    isHomeResponse,
  );
  const fallback = !live.active || live.snapshot.status === 'unsupported';
  useEffect(() => {
    if (!fallback) return;
    const timer = setInterval(() => {
      if (!document.hidden) setGeneration(value => value + 1);
    }, 30_000);
    return () => clearInterval(timer);
  }, [fallback]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const visibleHome = home?.project === project ? home : undefined;
  const healthFindingCount = EffectOption.getOrUndefined(
    EffectOption.map(EffectOption.fromNullishOr(visibleHome?.lanes), __effectArrayReceiver =>
      EffectOption.getOrUndefined(EffectArray.findFirst(__effectArrayReceiver, lane => lane.id === 'health')),
    ),
  )?.count;

  useEffect(() => {
    if (!fallback) return;
    let cancelled = false;
    const controller = new AbortController();
    setHome(undefined);
    setLoading(true);
    setError('');
    void api<HomeResponse>(
      `/api/home?project=${encodeURIComponent(project)}`,
      undefined,
      {
        signal: controller.signal,
        timeoutMilliseconds: 8_000,
      },
      isHomeResponse,
    )
      .then(result => {
        if (!cancelled && result.project === project) setHome(result);
      })
      .catch(cause => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [project, generation, fallback]);
  useEffect(() => {
    if (fallback) return;
    if (live.snapshot.status === 'ready' && live.snapshot.data.project === project) {
      setHome(live.snapshot.data);
      setError('');
      setLoading(false);
    } else if (live.snapshot.status === 'error') {
      setError(String(live.snapshot.error));
      setLoading(false);
    }
  }, [fallback, live.snapshot, project]);
  useEffect(() => {
    if (previousGeneration.current === generation) return;
    previousGeneration.current = generation;
    if (!fallback) live.invalidate();
  }, [generation]);

  return (
    <section aria-busy={loading} className="panel home-panel is-active">
      {showProjectSelector ? (
        <div className="home-head">
          <div>
            <p className="eyebrow">Project home</p>
            <h2>Your workspace, in context.</h2>
            <p className="muted">
              {project
                ? 'Your project’s living context, recent outcomes, and next decisions.'
                : 'Saved context and proposed knowledge across all projects.'}
            </p>
          </div>
          <label>
            Project
            <select aria-label="Home project" onChange={event => onProjectChange(event.target.value)} value={project}>
              <option value="">All</option>
              {EffectArray.map(projects, item => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : null}
      {projects.length === 0 &&
      visibleHome?.stats?.memories === 0 &&
      visibleHome?.stats?.pending === 0 &&
      !loading &&
      !error ? (
        <div className="home-empty">
          <h3>No project records yet</h3>
          <p>Open Context to create a scoped brief, or Library to save the first project memory.</p>
          <div className="action-row">
            <button onClick={() => onOpen('context')}>Open Context</button>
            <button onClick={() => onOpen('memory')}>Open Library</button>
          </div>
        </div>
      ) : error ? (
        <div className="home-empty" role="alert">
          <h3>Project home is unavailable</h3>
          <p>{error}</p>
        </div>
      ) : visibleHome ? (
        <>
          <div className="home-overview" aria-label={project ? 'Project overview' : 'All projects overview'}>
            <button onClick={() => onOpen('memory')}>
              <span>Memories</span>
              <strong>{visibleHome.stats?.memories ?? '—'}</strong>
              <small>{project ? 'Your project’s saved context' : 'Saved context across all projects'}</small>
            </button>
            <button onClick={() => onOpen('reviews')}>
              <span>Awaiting review</span>
              <strong>{visibleHome.stats?.pending ?? '—'}</strong>
              <small>Proposed knowledge to consider</small>
            </button>
            <button onClick={() => onOpen('context-health')}>
              <span>Health findings</span>
              <strong>{project ? (healthFindingCount ?? '—') : 'By project'}</strong>
              <small>{project ? 'Context that needs attention' : 'Choose a project to inspect its evidence'}</small>
            </button>
          </div>
          <section className="workspace-card home-next-actions">
            <header>
              <h3>Next up</h3>
            </header>
            {EffectArray.map(
              EffectArray.filter(visibleHome.lanes, lane => lane.id === 'reviews' || lane.id === 'health'),
              lane => (
                <div className="workspace-row" key={lane.id}>
                  {lane.id === 'reviews' ? <ListChecks aria-hidden="true" /> : <HeartPulse aria-hidden="true" />}
                  <div className="row-copy">
                    <strong>
                      {lane.id === 'reviews' ? 'Review proposed knowledge' : 'Check context that needs a decision'}
                    </strong>
                    <p>
                      {!project && lane.id === 'health'
                        ? 'Inspect each project with its own repository evidence.'
                        : lane.detail}
                    </p>
                  </div>
                  {lane.count !== undefined ? (
                    <span className={`workspace-status ${lane.status === 'attention' ? 'warn' : 'neutral'}`}>
                      {lane.count} {lane.id === 'reviews' ? 'reviews' : 'decisions'}
                    </span>
                  ) : null}
                  <button onClick={() => onOpen(lane.action)}>{lane.id === 'reviews' ? 'Review' : 'Inspect'}</button>
                </div>
              ),
            )}
            <div className="workspace-row">
              <Pencil aria-hidden="true" />
              <div className="row-copy">
                <strong>Capture knowledge in your own words</strong>
                <p>Save a decision, preference, or handoff for your next session.</p>
              </div>
              <button onClick={() => (onNewMemory ? onNewMemory() : onOpen('memory'))}>New memory</button>
            </div>
          </section>
          <section className="workspace-card home-handoffs">
            <header>
              <h3>Resume work</h3>
              <button onClick={() => onOpen('memory')}>Open Library</button>
            </header>
            {visibleHome.stats?.memories === undefined && visibleHome.handoffs.length === 0 ? (
              <p className="workspace-empty">Handoffs are unavailable. Refresh to retry.</p>
            ) : visibleHome.handoffs.length === 0 ? (
              <p className="workspace-empty">
                No active handoffs {project ? `for ${project}` : 'across all projects'}.
              </p>
            ) : (
              <ul>
                {EffectArray.map(visibleHome.handoffs, handoff => (
                  <li className="workspace-row" key={handoff.uri}>
                    <FileText aria-hidden="true" />
                    <button className="home-handoff-button" onClick={() => setHandoff(handoff)} type="button">
                      <strong>{handoff.topic ?? 'Untitled handoff'}</strong>
                      <span>
                        {!project ? `${handoff.project ?? 'Unassigned'} · ` : ''}
                        {new Date(handoff.timestamp).toLocaleString()}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="workspace-row">
              <ScanText aria-hidden="true" />
              <div className="row-copy">
                <strong>Start with a scoped brief</strong>
                <p>
                  {codeGraph
                    ? 'Bring relevant graph and memory evidence into your next task.'
                    : 'Bring relevant memory evidence into your next task.'}
                </p>
              </div>
              <button onClick={() => onOpen('context')}>Open Context</button>
            </div>
          </section>
          <div className="workspace-row home-project-setup">
            <Blocks />
            <div className="row-copy">
              <strong>Project setup</strong>
              <p>
                {codeGraph
                  ? 'Connect repositories, prepare worksets, and configure source material.'
                  : 'Connect repositories, define worksets, and configure source material.'}
              </p>
            </div>
            <button onClick={() => onOpen('worksets')}>Manage projects</button>
          </div>
        </>
      ) : (
        <div className="home-empty">Loading project home…</div>
      )}
      {handoff ? (
        <MemoryDetailModal
          key={handoff.uri}
          uri={handoff.uri}
          title={handoff.topic ?? 'Handoff'}
          onClose={() => setHandoff(undefined)}
          onOpenLibrary={uri => {
            setHandoff(undefined);
            if (onOpenMemory) onOpenMemory(uri);
            else onOpen('memory');
          }}
        />
      ) : null}
    </section>
  );
}
