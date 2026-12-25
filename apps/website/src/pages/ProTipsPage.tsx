import {Array as EffectArray, Option as EffectOption, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {useCallback, useEffect, useRef, useState, type MouseEvent, type Ref} from 'react';
import {AgentTrace} from '../components/AgentTrace';
import {CodeBlock} from '../components/CodeBlock';
import {Icon} from '../components/Icons';
import {InlineText} from '../components/InlineText';
import {SiteShell} from '../components/SiteShell';
import {movedProTips, proTipCategories, proTips, type ProTip, type ProTipCategory} from '../content/proTips';
import {docsArticleHref, setDocumentMeta, siteHref} from '../lib/site';
import {useSiteLocation} from '../lib/siteLocation';

type CategoryFilter = 'all' | ProTipCategory;

const categoryFilters: ReadonlyArray<{id: CategoryFilter; label: string}> = [
  {id: 'all', label: 'All tips'},
  ...proTipCategories,
];

function findTip(id: string): ProTip | undefined {
  return EffectOption.getOrUndefined(EffectArray.findFirst(proTips, tip => tip.id === id));
}

function categoryLabel(category: ProTipCategory): string {
  return pipe(
    EffectArray.findFirst(proTipCategories, ({id}) => id === category),
    EffectOption.match({onNone: () => '', onSome: ({label}) => label}),
  );
}

/** What /pro-tips/#<id> opens: a tip, or the docs section that replaced an old tip. */
function targetForHash(hash: string): {tip: ProTip} | {href: string} | undefined {
  const id = pipe(hash, EffectString.slice(1));
  const moved = movedProTips.get(id);
  if (moved && 'docsArticleId' in moved)
    return {href: `${docsArticleHref(moved.docsArticleId)}${moved.section ? `#${moved.section}` : ''}`};
  const tip = findTip(moved?.tipId ?? id);
  return tip && {tip};
}

function opensInPlace(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function TipArticle({
  tip,
  headingRef,
  onLinkClick,
}: {
  tip: ProTip;
  headingRef?: Ref<HTMLHeadingElement>;
  onLinkClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  return (
    <article className="tip-detail" id={tip.id} style={{scrollMarginTop: 96}}>
      <header>
        <span className="eyebrow">{categoryLabel(tip.category)}</span>
        <h2 ref={headingRef} tabIndex={-1}>
          {tip.title}
        </h2>
        <p>{tip.summary}</p>
      </header>
      <div className="tip-detail__why">
        <strong>When</strong>
        <p>{tip.when}</p>
      </div>
      <TipList title="What to do" items={tip.steps} onLinkClick={onLinkClick} />
      {EffectArray.map(tip.copy, ({label, text}) => (
        <CodeBlock key={label} label={label} code={text} />
      ))}
      <div className="tip-detail__why">
        <strong>You get</strong>
        <p>
          <InlineText>{tip.result}</InlineText>
        </p>
      </div>
      <AgentTrace scenario={tip.scenario} />
      <TipList title="Good to know" items={tip.limits} onLinkClick={onLinkClick} />
      <div className="tip-checklist">
        <h3>Read more</h3>
        <ul>
          {EffectArray.map(tip.links, link => (
            <li key={link.docsArticleId}>
              <Icon name="arrow" aria-hidden="true" />
              <a className="home-link" href={docsArticleHref(link.docsArticleId)}>
                {link.label}
              </a>
            </li>
          ))}
        </ul>
      </div>
    </article>
  );
}

function TipList({
  title,
  items,
  onLinkClick,
}: {
  title: string;
  items: readonly string[];
  onLinkClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  return (
    <div className="tip-checklist">
      <h3>{title}</h3>
      <ul>
        {EffectArray.map(items, item => (
          <li key={item}>
            <Icon name="check" aria-hidden="true" />
            <span>
              <InlineText onLinkClick={onLinkClick}>{item}</InlineText>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The page without JavaScript: all tips below each other, and a list of links to them. */
function AllTips() {
  return (
    <div className="tips-layout">
      <nav className="tips-index" aria-label="Pro tips">
        <ul>
          {EffectArray.map(proTips, tip => (
            <li key={tip.id}>
              <a className="home-link" href={`#${tip.id}`}>
                {tip.title}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <div>
        {EffectArray.map(proTips, tip => (
          <TipArticle key={tip.id} tip={tip} />
        ))}
      </div>
    </div>
  );
}

function TipExplorer({
  active,
  headingRef,
  onOpenTip,
  onLinkClick,
}: {
  active: ProTip;
  headingRef: Ref<HTMLHeadingElement>;
  onOpenTip: (id: string) => void;
  onLinkClick: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const [filter, setFilter] = useState<CategoryFilter>('all');
  // A link can open a tip of another group. Then the list shows all tips again.
  const category = filter === active.category ? filter : 'all';
  const visibleTips = category === 'all' ? proTips : EffectArray.filter(proTips, tip => tip.category === category);

  const chooseCategory = (next: CategoryFilter) => {
    setFilter(next);
    const first = EffectArray.findFirst(proTips, tip => tip.category === next);
    if (EffectOption.isSome(first) && active.category !== next) onOpenTip(first.value.id);
  };

  return (
    <>
      <div className="tips-filter" role="group" aria-label="Show tips about">
        {EffectArray.map(categoryFilters, item => (
          <button
            key={item.id}
            type="button"
            aria-pressed={category === item.id}
            onClick={() => chooseCategory(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="tips-layout">
        <nav className="tips-index" aria-label="Pro tips">
          {EffectArray.map(visibleTips, tip => (
            <button
              type="button"
              key={tip.id}
              aria-current={tip.id === active.id ? 'true' : undefined}
              className={tip.id === active.id ? 'is-active' : ''}
              onClick={() => onOpenTip(tip.id)}
            >
              <span>{pipe(String(proTips.indexOf(tip) + 1), EffectString.padStart(2, '0'))}</span>
              <div>
                <small>{categoryLabel(tip.category)}</small>
                <strong>{tip.title}</strong>
              </div>
              <Icon name="arrow" aria-hidden="true" />
            </button>
          ))}
        </nav>
        <TipArticle key={active.id} tip={active} headingRef={headingRef} onLinkClick={onLinkClick} />
      </div>
    </>
  );
}

export default function ProTipsPage() {
  const location = useSiteLocation();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [active, setActive] = useState(() => {
    const target = targetForHash(location.hash);
    return target && 'tip' in target ? target.tip : proTips[0];
  });

  const showHeading = useCallback(() => {
    window.requestAnimationFrame(() => {
      const heading = headingRef.current;
      if (!heading) return;
      heading.focus({preventScroll: true});
      const {top} = heading.getBoundingClientRect();
      if (top < 96 || top > window.innerHeight / 2) heading.closest('article')?.scrollIntoView();
    });
  }, []);

  const openHash = useCallback(
    (hash: string) => {
      const target = targetForHash(hash);
      if (!target) return;
      if ('href' in target) {
        window.location.replace(target.href);
        return;
      }
      // The router looks for an element with the id of the address, so the address of an old tip becomes the new one.
      if (hash !== `#${target.tip.id}`) window.history.replaceState({}, '', `#${target.tip.id}`);
      setActive(target.tip);
      showHeading();
    },
    [showHeading],
  );

  const openTip = useCallback(
    (id: string) => {
      if (window.location.hash !== `#${id}`) window.history.pushState({}, '', `#${id}`);
      openHash(`#${id}`);
    },
    [openHash],
  );

  const openLinkedTip = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      const {hash, pathname} = event.currentTarget;
      if (!opensInPlace(event) || pathname !== window.location.pathname || !targetForHash(hash)) return;
      event.preventDefault();
      openTip(pipe(hash, EffectString.slice(1)));
    },
    [openTip],
  );

  useEffect(() => {
    setDocumentMeta(
      'Pro tips',
      'What to say to your agent, and when: practical ways to use Threadnote, each with a short example.',
    );
  }, []);

  useEffect(() => {
    openHash(window.location.hash);
    const openCurrentHash = () => {
      if (window.location.hash) openHash(window.location.hash);
      else setActive(proTips[0]);
    };
    window.addEventListener('popstate', openCurrentHash);
    window.addEventListener('hashchange', openCurrentHash);
    return () => {
      window.removeEventListener('popstate', openCurrentHash);
      window.removeEventListener('hashchange', openCurrentHash);
    };
  }, [openHash]);

  return (
    <SiteShell page="pro-tips" fullBleed>
      <div className="home">
        <section className="home-hero">
          <div>
            <h1>Pro tips</h1>
            <p className="home-hero__lede">What to say to your agent, and when.</p>
            <p className="home-small">
              <strong>{proTips.length}</strong> tips, each with text that you can copy and a short example.
            </p>
          </div>
          <div>
            <h3>Start with these three</h3>
            {EffectArray.map(EffectArray.take(proTips, 3), tip => (
              <p key={tip.id}>
                <a href={`#${tip.id}`} onClick={openLinkedTip}>
                  {tip.title}
                </a>
              </p>
            ))}
          </div>
        </section>
      </div>

      <section className="tips-explorer content-section" aria-label="All tips">
        {typeof window === 'undefined' ? (
          <AllTips />
        ) : (
          <TipExplorer active={active} headingRef={headingRef} onOpenTip={openTip} onLinkClick={openLinkedTip} />
        )}
      </section>

      <div className="home">
        <section className="home-section">
          <h2>Not set up yet?</h2>
          <p>
            The tips work when Threadnote is installed and your agent is connected. Some tips need one more step, and
            they say which one.
          </p>
          <div className="home-hero__actions">
            <a className="button" href={docsArticleHref('installation')}>
              Install Threadnote
            </a>
            <a className="button button--ghost" href={siteHref('docs/')}>
              Read the docs
            </a>
          </div>
        </section>
      </div>
    </SiteShell>
  );
}
