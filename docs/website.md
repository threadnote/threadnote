# Threadnote website

The public Threadnote website is a separate React and TypeScript application under `apps/website/`. It is not a
Manager asset and is never copied into a standalone CLI release.

## Local development

```bash
bun install --frozen-lockfile
bun run site:dev
```

The site uses independent HTML entry points so every public route has a real document and works without hash routing:

- `/` — product landing page
- `/docs/` — searchable documentation; every article has its own `/docs/<article>/` page
- `/agents/` — supported coding agents, with a setup page for each one under `/docs/agent-<id>/`
- `/whats-new/` — articles and stable releases from 5.0.0 on; a new major version never removes older release pages
- `/pro-tips/` — short tips with examples
- `/faq/` — product questions

Run the website checks and a production build with:

```bash
bun run site:check
THREADNOTE_SITE_BASE=/ bun run site:build
```

The production output is `site-dist/`. It is ignored by Git and rejected if it appears inside `dist/`.

`site:build` runs the Vite client build and then `apps/website/tools/site-pages.ts`. The Bazel website build runs the
same shared program. All of this work happens at build time, because GitHub Pages serves only static files:

1. A temporary Vite SSR build of `apps/website/src/prerender.tsx` renders the React pages to HTML. The build deletes this
   bundle and never writes it to `site-dist/`.
2. Every documentation article gets its own HTML file with its full text and its canonical, Open Graph, and X card
   metadata. `site-articles.ts` writes the What's new index and posts. The other public pages get their full text.
3. Every documentation article also gets a Markdown copy at `/docs/<article>/index.md`, linked from the article HTML with
   `rel="alternate"`. `/llms.txt` lists all of these files and the other public pages. For What's new, it lists the
   index and not each post.
4. The build fails if a page in the sitemap has no HTML file, or if its `<main>` has no `h1` text or no text besides that
   `h1`. It also fails if a documentation article has no Markdown copy or if `/llms.txt` is missing or empty.

5. Every old address gets a small page that opens the article that has its content now. See
   [Rename or remove an article](#rename-or-remove-an-article).
6. The build fails if a page links to a page, a file, or a section of the website that does not exist. The message names
   the link and the pages that contain it.

Pages must therefore render without a browser. Read the URL with `useSiteLocation()` and the motion preference with
`usePrefersReducedMotion()`, and use `window` and `document` only in effects and event handlers. In the browser, React
replaces the static text when the page code is ready.

## Documentation articles

`apps/website/src/content/docs.ts` puts the articles of `src/content/articles/` into the groups of the sidebar.
`docsAgentIntegrations.ts` makes "Supported agents" and the page of each agent from
`packages/integrations/src/catalog.json`. The page of an agent has a `parentId`, so the sidebar does not list it. The
search, the sitemap, the Markdown copies and `/llms.txt` include it. `agentCatalogText.ts` has plain wording for the notes
in the catalog. When you change a note in the catalog, add its new wording there.

Each heading in an article has an id that comes from its text: "Remove a hook" becomes `#remove-a-hook`. If you change a
heading, its address changes too. The link check finds the links inside the website that you must change.

### Rename or remove an article

People and other websites have links to the old address, so keep it alive:

1. Add the old id and the new id to `apps/website/src/content/docsRedirects.ts`. For a page outside the documentation, add
   its path to `pageRedirects`.
2. Change the target of each redirect that pointed to the old id.
3. Change the links in the website. The link check accepts a link to an old address, because old posts contain them.

The build fails if the target of a redirect does not exist, or if an old id is also the id of an article. GitHub Pages
cannot send HTTP redirects, so an old address is a page with a `meta refresh`, a canonical link, and a visible link. The
browser also opens the correct article for the older form `/docs/#<article>`. A fragment is not part of an HTTP request, so
that form has no preview of its own.

Do not remove or rename a file in `apps/website/public/`. Posts and other websites link to them. The files
`performance-evidence*.json` and `graphify-intellij-evidence*.json` are measurements of earlier versions. Do not change
them: a name with a hash must keep the same content.

## Content and interaction contracts

- Treat current source, CLI help, MCP schemas, checked-in user guides, and tests as authoritative. The historical GitHub
  wiki describes Threadnote 3 and must not supply commands or facts.
- The code graph is optional and off by default. Describe it only in the article `code-graph` and in the reference.
- Write short sentences with common words. Explain a product word when it first appears. Give a number only with its source.
- Examples of sharing show the preview and the approval.
- Keep useful content in the DOM when animation is disabled. Honor reduced motion.

## GitHub Pages

`.github/workflows/pages.yml` builds the site with the repository-pinned Bun version, uploads only `site-dist/`, and
deploys it through GitHub Pages Actions. The production origin is `https://threadnote.io`, so the workflow builds with
`THREADNOTE_SITE_BASE=/` and all public routes live directly under the domain root.

The repository Pages source must be **GitHub Actions**, not the legacy `main:/docs` source. The transition page formerly
at `docs/index.html` has been retired; do not recreate it or configure Pages to publish the checked-in documentation
tree. A repository `CNAME` file is intentionally absent: GitHub ignores it for custom Actions-based Pages deployments,
and the custom domain is configured in repository settings.

### Custom-domain cutover

Perform the control-plane changes in this order to avoid domain takeover and certificate failures:

1. In personal **GitHub Settings → Pages**, add and verify `threadnote.io`. Publish the TXT record GitHub supplies at
   `_github-pages-challenge-Kashkovsky.threadnote.io` and retain it after verification.
2. After the Website workflow exists on `main`, set **Repository Settings → Pages → Source** to **GitHub Actions**.
3. In the same repository Pages settings, set the custom domain to `threadnote.io` before changing its public DNS.
4. Replace any registrar parking records with all four GitHub Pages apex `A` records:
   `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, and `185.199.111.153`.
5. Set `www` as a `CNAME` directly to `Kashkovsky.github.io` (without `/threadnote`), so GitHub can redirect it to the
   canonical apex. Do not point `www` at the apex and do not publish wildcard records.
6. Optionally add GitHub's four IPv6 `AAAA` records: `2606:50c0:8000::153`, `2606:50c0:8001::153`,
   `2606:50c0:8002::153`, and `2606:50c0:8003::153`.
7. After DNS propagation and certificate provisioning, enable **Enforce HTTPS**, dispatch the Website workflow, and
   verify `/`, `/docs/`, `/agents/`, `/whats-new/`, `/pro-tips/`, `/faq/`, `/robots.txt`, and
   `/sitemap.xml`.

After cutover, set the repository About homepage to `https://threadnote.io/` and submit
`https://threadnote.io/sitemap.xml` to the search-engine webmaster consoles in use. The default project Pages URL and
the configured `www` variant should redirect to the canonical apex.

The CLI release build copies only `assets/`, `config/`, `cursor-plugin/`, and `packages/manager/static/` into the npm
artifact. `bun run check:self-contained` rejects source-only trees such as `docs/`, `training/`, `apps/`, `packages/`,
and `site-dist/` inside a compiled release.
