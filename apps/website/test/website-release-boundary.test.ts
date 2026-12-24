import {isJsonObject} from '@threadnote/platform/json';
import {Array as EffectArray} from 'effect';
import {createHash} from './helpers/node-crypto.js';
import {execFileSync} from './helpers/node-child-process.js';
import {access, mkdir, mkdtemp, readFile, rm, stat, writeFile} from './helpers/node-fs-promises.js';
import {tmpdir} from './helpers/node-os.js';
import {join} from './helpers/node-path.js';
import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {loadLatestMajorWebsiteReleases, selectPublishedReleaseRefs} from '../tools/site-release-notes.js';
import {
  loadPreparedWebsiteMetadata,
  parsePreparedWebsiteMetadata,
  preparedWebsiteMetadataSchemaVersion,
} from '../tools/site-prepared-metadata.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const root = process.cwd();

describe('website and standalone release boundary', () => {
  it('consumes a versioned prepared metadata artifact without Git and rejects malformed or mismatched artifacts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'threadnote-site-metadata-'));
    const metadataPath = join(directory, 'site-metadata.json');
    const metadata = {
      articles: [],
      releaseMode: 'public',
      releases: [],
      schemaVersion: preparedWebsiteMetadataSchemaVersion,
      siteBase: '/',
    };
    try {
      await writeFile(metadataPath, `${JSON.stringify(metadata)}\n`);
      await expect(loadPreparedWebsiteMetadata({metadataPath, releaseMode: 'public', siteBase: '/'})).resolves.toEqual(
        metadata,
      );
      await expect(loadPreparedWebsiteMetadata({metadataPath, releaseMode: 'local', siteBase: '/'})).rejects.toThrow(
        'does not match this site base and release mode',
      );
      expect(() => parsePreparedWebsiteMetadata({...metadata, repositoryRoot: root})).toThrow(
        'unexpected or missing fields',
      );
    } finally {
      await rm(directory, {force: true, recursive: true});
    }
  });

  it('keeps documentation and website trees out of the standalone build', async () => {
    const buildSource = await readFile(join(root, 'scripts', 'build.ts'), 'utf8');

    expect(buildSource).toContain("const RELEASE_DIRECTORIES = ['assets', 'config', 'cursor-plugin'] as const;");
    expect(buildSource).toContain(
      "fs.copy(path.join(root, 'packages', 'manager', 'static'), path.join(outputRoot, 'manager')",
    );
    expect(buildSource).toContain(
      "const FORBIDDEN_RELEASE_DIRECTORIES = ['docs', 'training', 'apps', 'packages', 'site-dist'] as const;",
    );
  });

  it('uses the approved Continuum mark across README, website, and packaged Manager surfaces', async () => {
    const canonicalPath = join(root, 'assets', 'brand', 'threadnote-logo.svg');
    const websitePath = join(root, 'apps', 'website', 'public', 'threadnote-logo.svg');
    const [canonical, website, readme, brand, managerSource, managerUi, selfContainedCheck] = await Promise.all([
      readFile(canonicalPath, 'utf8'),
      readFile(websitePath, 'utf8'),
      readFile(join(root, 'README.md'), 'utf8'),
      readFile(join(root, 'apps', 'website', 'src', 'components', 'Brand.tsx'), 'utf8'),
      readFile(join(root, 'packages', 'manager', 'src', 'server.ts'), 'utf8'),
      readFile(join(root, 'packages', 'manager', 'src', 'navigation.tsx'), 'utf8'),
      readFile(join(root, 'scripts', 'check-self-contained.ts'), 'utf8'),
    ]);

    expect(website).toBe(canonical);
    const [favicon, circle] = await Promise.all([
      readFile(join(root, 'apps', 'website', 'public', 'favicon.svg'), 'utf8'),
      readFile(join(root, 'assets/brand/continuum/threadnote-circle-brand-dark.svg'), 'utf8'),
    ]);
    expect(favicon).toBe(circle);
    expect(favicon).toContain('<circle cx="128" cy="128" r="128" fill="#141b1e"/>');
    expect(readme).toContain('(prefers-color-scheme: dark)');
    expect(readme).toContain('threadnote-naked-brand-light.svg');
    expect(readme).toContain('./assets/brand/threadnote-logo.svg');
    expect(brand).toContain("siteHref('threadnote-logo.svg')");
    expect(brand).not.toContain('<svg');
    expect(managerSource).toContain("directory: 'assets/brand'");
    expect(managerSource).not.toContain('threadnote-logo-inverted.svg');
    for (const theme of ['light', 'dark']) {
      expect(managerSource).toContain(`'/threadnote-logo-${theme}.svg'`);
      expect(managerSource).toContain(`path: 'continuum/threadnote-circle-brand-${theme}.svg'`);
      expect(managerUi).toContain(`src="/threadnote-logo-${theme}.svg"`);
    }
    expect(selfContainedCheck).toContain('standalone build output does not contain the canonical Threadnote logo');

    expect(canonical).toContain('viewBox="0 0 256 256"');
    expect(canonical).toContain('fill="#67e8c7"');
    expect(canonical).not.toContain('linearGradient');
    expect(canonical).not.toContain('stop-color=');
    expect(canonical).toContain('stroke="#67e8c7"');
    expect(canonical).toContain('stroke-width="36"');
    expect(canonical).toContain('translate(128 128) scale(.86) translate(-134 -128)');
    expect(canonical).not.toMatch(
      /<\?(?:xml)|<!DOCTYPE|<(?:circle|filter|foreignObject|image|rect|script|text)\b|(?:href|xlink:href)=/,
    );
    const markPaths = EffectArray.map(
      [...Effect.pipe(canonical, EffectString.matchAll(/<path\b[^>]*\bd="([^"]+)"[^>]*\/>/g))],
      match => match[1],
    );
    expect(markPaths).toHaveLength(1);
    expect(markPaths[0]).toContain('H238M30 96H110');
    expect(
      createHash('sha256')
        .update(markPaths[0] ?? '')
        .digest('hex'),
    ).toBe('18c5a6586497960a69da473e7ededade79525f43c33115a546c7c31042a6d648');

    for (const legacyPath of [
      join(root, 'docs', 'threadnote-logo.svg'),
      join(root, 'docs', 'threadnote-logo-inverted.svg'),
      join(root, 'manager', 'threadnote-logo.svg'),
      join(root, 'manager', 'threadnote-logo-inverted.svg'),
    ]) {
      await expect(access(legacyPath)).rejects.toThrow();
    }

    for (const entry of [
      'index.html',
      'docs/index.html',
      'agents/index.html',
      'whats-new/index.html',
      'pro-tips/index.html',
      'faq/index.html',
    ]) {
      const html = await readFile(join(root, 'apps', 'website', entry), 'utf8');
      expect(html).toMatch(/<link rel="icon" href="(?:\.\/|\.\.\/)+favicon\.svg"/);
      expect(html).not.toMatch(/rel="icon"[^>]*threadnote-logo/);
    }
  });

  it('does not invoke the public website from the CLI build', async () => {
    const manifestValue: unknown = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (!isJsonObject(manifestValue)) throw new Error('Expected the root package manifest structure.');
    const scripts = manifestValue.scripts;
    const devDependencies = manifestValue.devDependencies;
    if (!isJsonObject(scripts) || !isJsonObject(devDependencies))
      throw new Error('Expected root package scripts and development dependencies.');

    expect(scripts.build).not.toContain('site:');
    expect(scripts['site:build']).toBeDefined();
    expect(scripts['site:build']).toContain('apps/website/tools/site-pages.ts');
    expect(scripts['site:check']).toContain('site:test');
    expect(devDependencies).toMatchObject({
      '@expo-google-fonts/spline-sans': '0.4.2',
      '@resvg/resvg-js': '2.6.2',
    });
  });

  it('gates the Pages deployment on website contract checks', async () => {
    const workflow = await readFile(join(root, '.github', 'workflows', 'pages.yml'), 'utf8');

    await expect(access(join(root, 'docs', 'index.html'))).rejects.toThrow();
    await expect(access(join(root, 'apps', 'website', 'public', 'CNAME'))).rejects.toThrow();
    expect(workflow).toContain('bun run site:check');
    expect(workflow).toContain('bun run site:build');
    expect(workflow).toContain('Load published immutable stable releases');
    expect(workflow).toContain('.immutable == true');
    expect(workflow).toContain("THREADNOTE_SITE_PUBLIC_BUILD: '1'");
    expect(workflow).toContain('THREADNOTE_SITE_PUBLISHED_RELEASES=');
    expect(workflow).toContain('EXPECTED_RELEASE_TAG: ${{ inputs.release_tag }}');
    expect(workflow).toContain('fetch-depth: 0');
    const pushTrigger = Effect.pipe(
      workflow,
      EffectString.slice(
        Effect.pipe(
          workflow,
          EffectString.indexOf('  push:'),
          Effect.Option.getOrElse(() => -1),
        ),
        Effect.pipe(
          workflow,
          EffectString.indexOf('  workflow_dispatch:'),
          Effect.Option.getOrElse(() => -1),
        ),
      ),
    );
    expect(pushTrigger).toContain('paths:');
    expect(pushTrigger).toContain('branches: [main]');
    expect(pushTrigger).not.toContain('tags:');
    expect(pushTrigger).toContain("'package.json'");
    expect(pushTrigger).toContain("'apps/website/**'");
    expect(pushTrigger).not.toContain("'src/**'");
    expect(workflow).toContain('path: site-dist');
    expect(workflow).toContain('actions/deploy-pages@');
    expect(workflow).toMatch(/^ {2}THREADNOTE_SITE_BASE: \/$/m);
  });

  it('keeps prepared and tagged releases off the public site until publication', async () => {
    const repository = await mkdtemp(join(tmpdir(), 'threadnote-prepared-site-release-'));
    const git = (...arguments_: string[]) =>
      execFileSync('git', arguments_, {cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
    const gitAt = (date: string, ...arguments_: string[]) =>
      execFileSync('git', arguments_, {
        cwd: repository,
        encoding: 'utf8',
        env: {...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date},
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    try {
      await mkdir(join(repository, '.github', 'release-notes'), {recursive: true});
      await writeFile(join(repository, 'package.json'), '{"version":"4.0.0"}\n');
      await writeFile(
        join(repository, '.github', 'release-notes', 'v4.0.0.md'),
        "## What's new\n\nThreadnote 4.0 is ready.\n\n### Standalone runtime\n",
      );
      git('init');
      git('add', '.');
      gitAt(
        '2026-08-10T10:00:00Z',
        '-c',
        'user.name=Threadnote Test',
        '-c',
        'user.email=threadnote@example.invalid',
        'commit',
        '-m',
        '4.0 release',
      );
      gitAt(
        '2026-08-10T10:05:00Z',
        '-c',
        'user.name=Threadnote Test',
        '-c',
        'user.email=threadnote@example.invalid',
        'tag',
        '-a',
        'v4.0.0',
        '-m',
        'v4.0.0',
      );

      await writeFile(join(repository, 'package.json'), '{"version":"4.1.1"}\n');
      await writeFile(
        join(repository, '.github', 'release-notes', 'v4.1.1.md'),
        "## What's new\n\nThreadnote 4.1.1 is ready.\n\n### Faster refreshes\n",
      );
      git('add', '.');
      gitAt(
        '2026-08-11T11:00:00Z',
        '-c',
        'user.name=Threadnote Test',
        '-c',
        'user.email=threadnote@example.invalid',
        'commit',
        '-m',
        'prepare 4.1.1',
      );

      const prepared = loadLatestMajorWebsiteReleases(repository);
      expect(EffectArray.map(prepared, release => release.version)).toEqual(['v4.0.0']);

      gitAt(
        '2026-08-12T12:00:00Z',
        '-c',
        'user.name=Threadnote Test',
        '-c',
        'user.email=threadnote@example.invalid',
        'tag',
        '-a',
        'v4.1.1',
        '-m',
        'v4.1.1',
      );
      const tagged = loadLatestMajorWebsiteReleases(repository);
      expect(EffectArray.map(tagged, release => release.version)).toEqual(['v4.1.1', 'v4.0.0']);
      expect(new Date(tagged[0].publishedAt).toISOString()).toBe('2026-08-12T12:00:00.000Z');

      const earlierPublished = {tagName: 'v4.0.0', publishedAt: '2026-08-10T12:00:00Z'};
      const unpublished = loadLatestMajorWebsiteReleases(repository, JSON.stringify([earlierPublished]));
      expect(EffectArray.map(unpublished, release => release.version)).toEqual(['v4.0.0']);
      const released = loadLatestMajorWebsiteReleases(
        repository,
        JSON.stringify([earlierPublished, {tagName: 'v4.1.1', publishedAt: '2026-08-13T09:00:00Z'}]),
      );
      expect(EffectArray.map(released, release => release.version)).toEqual(['v4.1.1', 'v4.0.0']);
      expect(released[0]).toMatchObject({
        releaseUrl: 'https://github.com/threadnote/threadnote/releases/tag/v4.1.1',
        summary: 'Threadnote 4.1.1 is ready.',
        publishedAt: '2026-08-13T09:00:00Z',
      });
      expect(() => loadLatestMajorWebsiteReleases(repository, '[]')).toThrow('must contain releases');
    } finally {
      await rm(repository, {force: true, recursive: true});
    }
  });

  it('selects only published tagged refs without changing the input or order', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.record({patch: fc.nat({max: 1000}), published: fc.boolean()}), {
          maxLength: 30,
          minLength: 1,
          selector: entry => entry.patch,
        }),
        entries => {
          const tagged = EffectArray.map(entries, ({patch}) => ({
            major: 4,
            minor: 1,
            patch,
            version: `v4.1.${patch}`,
            publishedAt: 'tag-date',
          }));
          const original = structuredClone(tagged);
          const publishedAtByTag = new Map(
            EffectArray.map(
              EffectArray.filter(entries, entry => entry.published),
              entry => [`v4.1.${entry.patch}`, 'release-date'],
            ),
          );
          const selected = selectPublishedReleaseRefs(tagged, publishedAtByTag);
          expect(EffectArray.map(selected, release => release.version)).toEqual(
            EffectArray.map(
              EffectArray.filter(tagged, release => publishedAtByTag.has(release.version)),
              release => release.version,
            ),
          );
          expect(EffectArray.every(selected, release => release.publishedAt === 'release-date')).toBe(true);
          expect(tagged).toEqual(original);
        },
      ),
      {numRuns: 100},
    );
  });

  it('fails a public site build when publication metadata is unavailable', () => {
    const previousMode = process.env.THREADNOTE_SITE_PUBLIC_BUILD;
    const previousReleases = process.env.THREADNOTE_SITE_PUBLISHED_RELEASES;
    try {
      process.env.THREADNOTE_SITE_PUBLIC_BUILD = '1';
      delete process.env.THREADNOTE_SITE_PUBLISHED_RELEASES;
      expect(() => loadLatestMajorWebsiteReleases(root)).toThrow(
        'Public website builds require published GitHub release metadata',
      );
    } finally {
      if (previousMode === undefined) delete process.env.THREADNOTE_SITE_PUBLIC_BUILD;
      else process.env.THREADNOTE_SITE_PUBLIC_BUILD = previousMode;
      if (previousReleases === undefined) delete process.env.THREADNOTE_SITE_PUBLISHED_RELEASES;
      else process.env.THREADNOTE_SITE_PUBLISHED_RELEASES = previousReleases;
    }
  });

  it('uses threadnote.io as the single public website origin', async () => {
    const origin = 'https://threadnote.io';
    const entries = [
      ['index.html', '/', 'brand/avatars/threadnote-avatar-brand-dark-1024.png'],
      ['docs/index.html', '/docs/', 'brand/avatars/threadnote-avatar-brand-dark-1024.png'],
      ['agents/index.html', '/agents/', 'brand/avatars/threadnote-avatar-brand-dark-1024.png'],
      ['whats-new/index.html', '/whats-new/', 'brand/avatars/threadnote-avatar-brand-dark-1024.png'],
      ['pro-tips/index.html', '/pro-tips/', 'brand/avatars/threadnote-avatar-brand-dark-1024.png'],
      ['faq/index.html', '/faq/', 'brand/avatars/threadnote-avatar-brand-dark-1024.png'],
    ] as const;
    const htmlDocuments = await Promise.all(
      EffectArray.map(entries, async ([entry, route, socialImage]) => ({
        route,
        socialImage,
        html: await readFile(join(root, 'apps', 'website', entry), 'utf8'),
      })),
    );

    for (const {route, socialImage, html} of htmlDocuments) {
      expect(html).toContain(`<link rel="canonical" href="${origin}${route}" />`);
      expect(html).toContain(`<meta property="og:url" content="${origin}${route}" />`);
      expect(html).toContain(`<meta property="og:image" content="${origin}/${socialImage}" />`);
      expect(html).toContain(`<meta name="twitter:image" content="${origin}/${socialImage}" />`);
      expect(html).toContain('<meta property="og:image:width" content="1024" />');
      expect(html).toContain('<meta property="og:image:height" content="1024" />');
      expect(html).toContain('<meta name="twitter:card" content="summary" />');
      const png = await readFile(join(root, 'apps', 'website', 'public', socialImage));
      expect(png.readUInt32BE(16)).toBe(1024);
      expect(png.readUInt32BE(20)).toBe(1024);
      expect(html).not.toContain('kashkovsky.github.io/threadnote');
    }

    await expect(access(join(root, 'apps', 'website', 'public', 'whats-new-og.png'))).rejects.toThrow();

    const structuredDataSource = Effect.pipe(htmlDocuments[0]?.html, effectOptionalString =>
      effectOptionalString == null
        ? undefined
        : Effect.pipe(
            effectOptionalString,
            EffectString.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/),
            Effect.Option.getOrElse(() => null),
          ),
    )?.[1];
    expect(structuredDataSource).toBeDefined();
    expect(JSON.parse(structuredDataSource ?? '{}')).toMatchObject({
      '@context': 'https://schema.org',
      '@graph': [
        {'@type': 'WebSite', url: `${origin}/`},
        {'@type': 'SoftwareApplication', url: `${origin}/`},
      ],
    });

    const [sitemap, robots, readme, manifest, pagesWorkflow, ciWorkflow, bazelTargets] = await Promise.all([
      readFile(join(root, 'apps', 'website', 'public', 'sitemap.xml'), 'utf8'),
      readFile(join(root, 'apps', 'website', 'public', 'robots.txt'), 'utf8'),
      readFile(join(root, 'README.md'), 'utf8'),
      readFile(join(root, 'package.json'), 'utf8'),
      readFile(join(root, '.github', 'workflows', 'pages.yml'), 'utf8'),
      readFile(join(root, '.github', 'workflows', 'ci.yml'), 'utf8'),
      readFile(join(root, 'tools', 'bazel', 'target-specs.mjs'), 'utf8'),
    ]);
    const sitemapLocations = EffectArray.map(
      [...Effect.pipe(sitemap, EffectString.matchAll(/<loc>([^<]+)<\/loc>/g))],
      match => match[1],
    );

    expect(sitemapLocations).toEqual(EffectArray.map(entries, ([, route]) => `${origin}${route}`));
    expect(robots).toContain(`Sitemap: ${origin}/sitemap.xml`);
    expect(readme).toContain(`**Website:** ${origin}/`);
    expect(readme).toContain(`**Documentation:** ${origin}/docs/`);
    expect(JSON.parse(manifest)).toMatchObject({homepage: `${origin}/`});
    expect(pagesWorkflow).toMatch(/^ {2}THREADNOTE_SITE_BASE: \/$/m);
    expect(bazelTargets).toContain("THREADNOTE_SITE_BASE: '/'");
    expect(ciWorkflow).toContain('fetch-depth: 0');

    for (const source of [sitemap, robots, readme, manifest, pagesWorkflow, ciWorkflow, bazelTargets]) {
      expect(source).not.toContain('kashkovsky.github.io/threadnote');
    }
  });

  it('packages agent instruction profiles outside the public docs tree', async () => {
    const agentIntegrations = await readFile(
      join(root, 'apps', 'threadnote', 'src', 'agent_integration', 'index.ts'),
      'utf8',
    );
    const [defaultTemplate, personalCursorCloudTemplate] = await Promise.all([
      stat(join(root, 'config', 'agent-instructions.md')),
      stat(join(root, 'config', 'agent-profiles', 'cursor-cloud-personal', 'agent-instructions.md')),
    ]);

    expect(agentIntegrations).toContain("path.join(root, 'config')");
    expect(agentIntegrations).toContain("path.join(root, 'config', 'agent-profiles', profile)");
    expect(agentIntegrations).not.toContain("'docs', 'agent-instructions.md'");
    expect(defaultTemplate.isFile()).toBe(true);
    expect(personalCursorCloudTemplate.isFile()).toBe(true);
  });
});
