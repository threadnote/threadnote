import '@fontsource-variable/spline-sans';
import '@fontsource-variable/jetbrains-mono';
import {
  Component,
  StrictMode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import {createRoot} from 'react-dom/client';
import {
  commitPreparedRoute,
  createSitePageModuleCache,
  isSameDocumentNavigation,
  sitePageForPathname,
  type SitePage,
} from './lib/routes';
import {focusInPlace, openHashTarget} from './lib/focusTarget';
import {SiteLocationContext} from './lib/siteLocation';
import {pageLoaders} from './pageLoaders';
import './styles.css';
import './home.css';

function PageUnavailable() {
  return (
    <main className="page-error" role="alert">
      <span className="eyebrow">Page unavailable</span>
      <h1>Threadnote could not load this route.</h1>
      <p>The website may have been updated while this tab was open. Reload to fetch the current assets.</p>
      <button type="button" onClick={() => window.location.reload()}>
        Reload page
      </button>
    </main>
  );
}

class RouteErrorBoundary extends Component<{readonly children: ReactNode}, {readonly failed: boolean}> {
  override state = {failed: false};

  static getDerivedStateFromError(): {readonly failed: boolean} {
    return {failed: true};
  }

  override render(): ReactNode {
    return this.state.failed ? <PageUnavailable /> : this.props.children;
  }
}

const pageModuleCache = createSitePageModuleCache(pageLoaders);

function declaredInitialPage(): SitePage {
  const routedPage = sitePageForPathname(window.location.pathname, import.meta.env.BASE_URL);
  if (routedPage) return routedPage;
  const page = document.body.dataset.page;
  switch (page) {
    case 'docs':
      return page;
    case 'agents':
      return page;
    case 'whats-new':
      return page;
    case 'pro-tips':
      return page;
    case 'faq':
      return page;
    default:
      return 'home';
  }
}

const initialPage = declaredInitialPage();

type ActiveRoute = Readonly<{
  page: SitePage;
  Page: ComponentType;
  href: string;
  /**
   * 'load' marks the page the browser opened, whose static text the reader may already have scrolled. 'link' opened
   * another path. 'docs-history' is Back or Forward between docs addresses, which the docs page handles itself.
   */
  arrival: 'load' | 'link' | 'docs-history' | 'other';
  /**
   * Counts the links that opened another path. A docs page changes its own article and URL without the router, so a link
   * back to `href` must still replace the page.
   */
  navigation: number;
}>;

function RoutedPage({route}: {readonly route: ActiveRoute}) {
  const location = useMemo(() => new URL(route.href), [route.href]);

  useLayoutEffect(() => {
    if (route.arrival === 'docs-history' || (route.arrival === 'load' && !location.hash)) return;
    // On first load, keep a position that the reader or the browser's own anchor jump has already chosen. Mounting
    // replaced the static text and lost the browser's focus position, so the target still needs focus.
    const keepsPosition = route.arrival === 'load' && window.scrollY > 0;
    if (openHashTarget(location, !keepsPosition) || keepsPosition) return;
    window.scrollTo({left: 0, top: 0, behavior: route.page === 'docs' ? 'instant' : 'auto'});
    // The link that had the focus is gone. Without this, the focus starts again at the top of the document.
    if (route.arrival === 'link') {
      const start = document.querySelector<HTMLElement>('#main-content h1') ?? document.getElementById('main-content');
      if (start) focusInPlace(start);
    }
    // A hash link on the same page does not change the route. Going back from it changes nothing here, so the position
    // that the browser restores stays.
  }, [location, route.navigation]);

  return (
    <SiteLocationContext value={location}>
      {/* The docs page changes its own article after Back and Forward, so a new path must not replace it. */}
      <route.Page key={route.page === 'docs' ? route.navigation : `${route.navigation}:${location.pathname}`} />
    </SiteLocationContext>
  );
}

function WebsiteRouter({InitialPage}: {readonly InitialPage: ComponentType}) {
  const [route, setRoute] = useState<ActiveRoute>({
    page: initialPage,
    Page: InitialPage,
    href: window.location.href,
    arrival: 'load',
    navigation: 0,
  });
  const requestedNavigation = useRef(0);

  useEffect(() => {
    const pageForAnchor = (anchor: HTMLAnchorElement): SitePage | undefined => {
      if (anchor.target && anchor.target !== '_self') return undefined;
      if (anchor.hasAttribute('download')) return undefined;
      const url = new URL(anchor.href, window.location.href);
      if (url.origin !== window.location.origin) return undefined;
      return sitePageForPathname(url.pathname, import.meta.env.BASE_URL);
    };

    const navigate = async (url: URL, mode: 'push' | 'pop'): Promise<void> => {
      const nextPage = sitePageForPathname(url.pathname, import.meta.env.BASE_URL);
      if (!nextPage) return;
      const request = requestedNavigation.current + 1;
      requestedNavigation.current = request;

      try {
        await commitPreparedRoute(
          () => pageModuleCache.load(nextPage),
          () => request === requestedNavigation.current,
          module => {
            // A link that changes only the query keeps the page mounted, and with it the reader's focus.
            const opensPath = mode === 'push' && url.pathname !== window.location.pathname;
            if (mode === 'push') window.history.pushState({}, '', url);
            document.body.dataset.page = nextPage;
            setRoute(({navigation, page}) => ({
              page: nextPage,
              Page: module.default,
              href: url.href,
              arrival: opensPath
                ? 'link'
                : mode === 'pop' && page === 'docs' && nextPage === 'docs'
                  ? 'docs-history'
                  : 'other',
              navigation: opensPath ? navigation + 1 : navigation,
            }));
          },
        );
      } catch {
        window.location.assign(url);
      }
    };

    const click = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest<HTMLAnchorElement>('a[href]');
      if (!anchor || !pageForAnchor(anchor)) return;

      const url = new URL(anchor.href, window.location.href);
      const currentUrl = new URL(window.location.href);
      if (url.href === currentUrl.href) {
        openHashTarget(url, false);
        return;
      }
      if (isSameDocumentNavigation(currentUrl, url)) {
        event.preventDefault();
        window.history.pushState({}, '', url);
        if (!openHashTarget(url) && !url.hash) window.scrollTo({left: 0, top: 0});
        return;
      }
      event.preventDefault();
      void navigate(url, 'push');
    };

    const prefetch = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest<HTMLAnchorElement>('a[href]');
      if (!anchor) return;
      const page = pageForAnchor(anchor);
      if (page) void pageModuleCache.prefetch(page);
    };

    const popstate = () => {
      void navigate(new URL(window.location.href), 'pop');
    };

    document.addEventListener('click', click);
    document.addEventListener('pointerover', prefetch, {passive: true});
    document.addEventListener('focusin', prefetch);
    window.addEventListener('popstate', popstate);
    return () => {
      requestedNavigation.current += 1;
      document.removeEventListener('click', click);
      document.removeEventListener('pointerover', prefetch);
      document.removeEventListener('focusin', prefetch);
      window.removeEventListener('popstate', popstate);
    };
  }, []);

  return (
    <RouteErrorBoundary key={route.page}>
      <RoutedPage route={route} />
    </RouteErrorBoundary>
  );
}

/** Mount only when the page is ready, so its prerendered text stays readable until React replaces it. */
async function mountWebsite(root: HTMLElement): Promise<void> {
  let InitialPage: ComponentType;
  try {
    InitialPage = (await pageModuleCache.load(initialPage)).default;
  } catch (error) {
    if (!root.hasChildNodes()) createRoot(root).render(<PageUnavailable />);
    // Nothing handles this rejection, so the browser writes it to its console.
    throw error;
  }
  createRoot(root).render(
    <StrictMode>
      <WebsiteRouter InitialPage={InitialPage} />
    </StrictMode>,
  );
}

const root = document.getElementById('root');

if (!root) {
  throw new Error('Threadnote website root is missing.');
}

void mountWebsite(root);
