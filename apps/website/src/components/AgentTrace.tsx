import {Array as EffectArray} from 'effect';
import {useEffect, useMemo, useRef, useState} from 'react';
import {usePrefersReducedMotion} from '../lib/reducedMotion';

export type TraceStep = {
  kind: 'user' | 'tool' | 'result' | 'assistant' | 'action';
  actor: string;
  text: string;
  meta?: string;
  evidence?: string[];
};

export type TraceScenario = {
  eyebrow: string;
  title: string;
  description: string;
  steps: TraceStep[];
};

export function AgentTrace({scenario}: {scenario: TraceScenario}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const reducedMotion = usePrefersReducedMotion();
  const [visibleCount, setVisibleCount] = useState(reducedMotion ? scenario.steps.length : 1);
  const [playing, setPlaying] = useState(false);
  const [hasPlayed, setHasPlayed] = useState(false);
  const [inView, setInView] = useState(false);
  const [pageVisible, setPageVisible] = useState(true);

  useEffect(() => {
    if (reducedMotion) {
      setVisibleCount(scenario.steps.length);
      setPlaying(false);
    } else {
      setVisibleCount(1);
      setPlaying(false);
      setHasPlayed(false);
    }
  }, [reducedMotion, scenario]);

  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry?.isIntersecting === true), {threshold: 0.6});
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const update = () => setPageVisible(!document.hidden);
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  useEffect(() => {
    if (inView && !hasPlayed && !reducedMotion) {
      setPlaying(true);
      setHasPlayed(true);
    }
  }, [hasPlayed, inView, reducedMotion]);

  useEffect(() => {
    if (!playing || !inView || !pageVisible || reducedMotion) return;
    if (visibleCount >= scenario.steps.length) {
      setPlaying(false);
      return;
    }
    const current = scenario.steps[visibleCount];
    const delay = current?.kind === 'result' ? 720 : current?.kind === 'tool' ? 900 : 1050;
    const timer = window.setTimeout(() => {
      setVisibleCount(count => Math.min(count + 1, scenario.steps.length));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [inView, pageVisible, playing, reducedMotion, scenario.steps, visibleCount]);

  const evidence = useMemo(() => {
    const evidenceItems = EffectArray.flatMap(scenario.steps.slice(0, visibleCount), step => step.evidence ?? []);
    return EffectArray.filter(evidenceItems, (item, index) => evidenceItems.indexOf(item) === index);
  }, [scenario.steps, visibleCount]);

  const replay = () => {
    setVisibleCount(1);
    setPlaying(true);
    setHasPlayed(true);
  };

  const step = () => {
    setPlaying(false);
    setVisibleCount(count => (count >= scenario.steps.length ? 1 : count + 1));
  };

  return (
    <div className="agent-trace" ref={rootRef} role="group" aria-label={`Example conversation: ${scenario.title}`}>
      <header className="agent-trace__header">
        <div>
          <span className="eyebrow">{scenario.eyebrow}</span>
          <h3>{scenario.title}</h3>
          <p>{scenario.description}</p>
        </div>
        {!reducedMotion && (
          <div className="agent-trace__controls" role="group" aria-label="Play the example">
            <button type="button" onClick={replay}>
              Play again
            </button>
            <button type="button" onClick={step}>
              Next step
            </button>
          </div>
        )}
      </header>
      <div className="agent-trace__body">
        <div className="trace-pane trace-pane--conversation">
          <div className="trace-pane__label">
            <span>Conversation</span>
            <span className={playing ? 'live-indicator live-indicator--active' : 'live-indicator'}>
              {playing ? 'playing' : 'example'}
            </span>
          </div>
          <ol className="trace-list" aria-live="polite">
            {EffectArray.map(scenario.steps, (item, index) => {
              const visible = index < visibleCount;
              if (item.kind === 'tool' || item.kind === 'result') return null;
              return (
                <li
                  key={`${item.actor}-${index}`}
                  className={`trace-message trace-message--${item.kind}${visible ? ' is-visible' : ''}`}
                  aria-hidden={!visible}
                >
                  <span>{item.actor}</span>
                  <p>{item.text}</p>
                  {item.meta && <code>{item.meta}</code>}
                </li>
              );
            })}
          </ol>
        </div>
        <div className="trace-pane trace-pane--tools">
          <div className="trace-pane__label">
            <span>Threadnote</span>
            <span>
              {Math.min(visibleCount, scenario.steps.length)}/{scenario.steps.length}
            </span>
          </div>
          <ol className="tool-trace" aria-label="What the agent asks and what Threadnote answers">
            {EffectArray.map(scenario.steps, (item, index) => {
              const visible = index < visibleCount;
              if (item.kind !== 'tool' && item.kind !== 'result') return null;
              return (
                <li
                  key={`${item.actor}-${index}`}
                  className={`tool-call tool-call--${item.kind}${visible ? ' is-visible' : ''}`}
                  aria-hidden={!visible}
                >
                  <div>
                    <span className="tool-call__icon" aria-hidden="true">
                      {item.kind === 'tool' ? '↗' : '↙'}
                    </span>
                    <strong>{item.actor}</strong>
                  </div>
                  <code>{item.text}</code>
                  {item.meta && <small>{item.meta}</small>}
                </li>
              );
            })}
          </ol>
        </div>
        <aside className="trace-pane trace-pane--evidence">
          <div className="trace-pane__label">
            <span>Notes and files</span>
            <span>{evidence.length}</span>
          </div>
          {evidence.length ? (
            <ul className="evidence-list">
              {EffectArray.map(evidence, item => (
                <li key={item}>
                  <span aria-hidden="true">◆</span>
                  <code>{item}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty-state">The notes and files of the example appear here.</p>
          )}
          <div className="privacy-badge">
            <span className="status-dot" />
            Invented example
          </div>
        </aside>
      </div>
    </div>
  );
}
