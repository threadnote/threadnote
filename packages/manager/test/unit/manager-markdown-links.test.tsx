import {Array as EffectArray} from 'effect';
// @vitest-environment happy-dom
import React, {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import fc from 'fast-check';
import {defaultUrlTransform} from 'react-markdown';
import {MemoryBody} from '../../src/detail_modal.js';
import {MemoryExcerpt} from '../../src/review_presentation.js';
import {MarkdownViewer} from '../../src/ui/controls.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {configurable: true, value: true});
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

async function render(markdown: string, onOpenMemory?: (uri: string) => void) {
  await act(async () => root.render(<MarkdownViewer markdown={markdown} onOpenMemory={onOpenMemory} />));
}

it('retains canonical destinations for labeled memory links and intercepts their clicks once', async () => {
  const canonical = 'threadnote://user/test/memories/durable/projects/demo/target.md';
  const alias = 'threadnote://memory/tn_0123456789abcdef0123456789abcdef';
  const open = vi.fn();
  await render(`- [current](<${canonical}>)\n- [stable alias](<${alias}>)`, open);

  const links = [...host.querySelectorAll<HTMLAnchorElement>('a')];
  expect(EffectArray.map(links, link => link.getAttribute('href'))).toEqual([canonical, alias]);
  expect(EffectArray.map(links, link => link.textContent)).toEqual(['current', 'stable alias']);
  const event = new MouseEvent('click', {bubbles: true, cancelable: true});
  await act(async () => links[0].dispatchEvent(event));
  expect(event.defaultPrevented).toBe(true);
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith(canonical);
});

it('retains the default URL policy for other anchors and without a navigation callback', async () => {
  const links = [
    ['https', 'https://example.test/path?q=one&x=two'],
    ['mailto', 'mailto:person@example.test'],
    ['relative', '../guide.md'],
    ['hash', '#section'],
    ['unsafe', 'javascript:alert(1)'],
    ['threadnote-other', 'threadnote://source/github/repo'],
  ] as const;
  const markdown = EffectArray.join(
    EffectArray.map(links, ([label, href]) => `[${label}](<${href}>)`),
    '\n\n',
  );
  await render(markdown, () => undefined);
  const rendered = [...host.querySelectorAll<HTMLAnchorElement>('a')];
  expect(EffectArray.map(rendered, link => link.getAttribute('href'))).toEqual(
    EffectArray.map(links, ([, href]) => defaultUrlTransform(href)),
  );

  await render(`[memory](<threadnote://user/test/memories/durable/projects/demo/target.md>)`);
  expect(host.querySelector('a')?.getAttribute('href')).toBe(
    defaultUrlTransform('threadnote://user/test/memories/durable/projects/demo/target.md'),
  );
});

it('preserves generated canonical and stable memory targets independently of escaped labels', async () => {
  const segment = fc
    .array(fc.constantFrom('a', 'Z', '0', '_', '-', 'é', '雪', ' ', '/', '?', '%', '#'), {minLength: 1, maxLength: 12})
    .map(parts => encodeURIComponent(EffectArray.join(parts, '')));
  const href = fc.oneof(
    fc
      .tuple(segment, segment, segment)
      .map(
        ([project, folder, file]) => `threadnote://user/test/memories/durable/projects/${project}/${folder}/${file}.md`,
      ),
    fc
      .array(fc.constantFrom(...'0123456789abcdef'), {minLength: 32, maxLength: 32})
      .map(id => `threadnote://memory/tn_${EffectArray.join(id, '')}`),
  );
  const label = fc.stringMatching(/^[a-zA-Z0-9 &<>]{1,16}$/);

  await fc.assert(
    fc.asyncProperty(href, label, async (target, text) => {
      const open = vi.fn();
      await render(`[${Effect.pipe(text, EffectString.replace(/[\\[\]]/g, '\\$&'))}](<${target}>)`, open);
      const link = host.querySelector<HTMLAnchorElement>('a');
      expect(link?.getAttribute('href')).toBe(target);
      const event = new MouseEvent('click', {bubbles: true, cancelable: true});
      await act(async () => link!.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(open.mock.calls).toEqual([[target]]);
    }),
    {numRuns: 48},
  );
});

it('matches the default URL transform for generated non-memory destinations', async () => {
  const tail = fc.stringMatching(/^[a-zA-Z0-9_/-]{0,12}$/);
  const destination = fc.oneof(
    tail.map(path => `https://example.test/${path}`),
    tail.map(path => `mailto:user-${path}@example.test`),
    tail.map(path => `./${path}`),
    tail.map(fragment => `#${fragment}`),
    tail.map(value => `javascript:${value}`),
    tail.map(value => `data:text/plain,${value}`),
    tail.map(value => `threadnote://source/${value}`),
  );

  await fc.assert(
    fc.asyncProperty(destination, async href => {
      await render(`[destination](<${href}>)`, () => undefined);
      expect(host.querySelector('a')?.getAttribute('href')).toBe(defaultUrlTransform(href));
    }),
    {numRuns: 48},
  );
});

it('does not extend the memory link exception to image sources', async () => {
  await render('![memory image](<threadnote://user/test/memories/durable/projects/demo/image.png>)', () => undefined);
  expect(defaultUrlTransform('threadnote://user/test/memories/durable/projects/demo/image.png')).toBe('');
  expect(host.querySelector('img')?.getAttribute('src')).toBeNull();
});

it('preserves authorized memory navigation through review body and excerpt wrappers', async () => {
  const target = 'threadnote://memory/tn_0123456789abcdef0123456789abcdef';
  const markdown = `[Related](<${target}>)`;
  const open = vi.fn();
  await act(async () =>
    root.render(
      <>
        <MemoryBody content={markdown} onOpenMemory={open} />
        <MemoryExcerpt markdown onOpenMemory={open}>
          {markdown}
        </MemoryExcerpt>
      </>,
    ),
  );
  const links = [...host.querySelectorAll<HTMLAnchorElement>('a')];
  expect(EffectArray.map(links, link => link.getAttribute('href'))).toEqual([target, target]);
  for (const link of links)
    await act(async () => link.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true})));
  expect(open.mock.calls).toEqual([[target], [target]]);
});

it('shows names and lines as they are stored', async () => {
  await render(
    'Exported in src/__init__.py, **not** `__main__`.\nApplies to: a*b*c, *d*\nAvoid: b\n\n- task: c\n  next: d',
  );
  expect(host.querySelector('p')?.innerHTML).toBe(
    'Exported in src/__init__.py, <strong>not</strong> <code>__main__</code>.<br>\nApplies to: a*b*c, <em>d</em><br>\nAvoid: b',
  );
  expect(host.querySelector('li')?.innerHTML).toBe('task: c<br>\nnext: d');
});

it('joins the lines of a text with fixed-width lines', async () => {
  await act(async () => root.render(<MarkdownViewer markdown={'One sentence\non two __lines__.'} wrapped />));
  expect(host.querySelector('p')?.innerHTML).toBe('One sentence\non two <strong>lines</strong>.');
});
