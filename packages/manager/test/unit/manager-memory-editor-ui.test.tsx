// @vitest-environment happy-dom
import {Array as EffectArray} from 'effect';
import * as Effect from 'effect';
import * as EffectString from 'effect/String';
import React, {act, useState} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {$getRoot, $getSelection, $isRangeSelection, getNearestEditorFromDOMNode} from 'lexical';
import {afterEach, expect, it, vi} from 'vitest';
import {MemoryEditor} from '../../src/memory_editor.js';

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

async function open(body: string) {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {configurable: true, value: true});
  const change = vi.fn<(content: string) => void>();
  const header = 'MEMORY\nkind: durable\nmemory_id: stable\n\n';
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  function Harness() {
    const [content, setContent] = useState(header + body);
    return (
      <MemoryEditor
        content={content}
        disabled={false}
        onChange={next => {
          change(next);
          setContent(next);
        }}
      />
    );
  }
  await act(async () => root?.render(<Harness />));
  const source = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Memory Markdown source"]');
  return {change, container, header, source};
}

async function replaceText(area: HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text);
    area.dispatchEvent(new Event('input', {bubbles: true}));
  });
}

/** Types after the last text of the rich editor. */
async function typeAtEnd(container: HTMLElement, text: string) {
  const editor = getNearestEditorFromDOMNode(container.querySelector('.markdown-body'));
  for (const character of text)
    await act(async () => {
      editor?.update(
        () => {
          if (!$isRangeSelection($getSelection())) ($getRoot().getAllTextNodes().at(-1) ?? $getRoot()).selectEnd();
          $getSelection()?.insertText(character);
        },
        {discrete: true},
      );
    });
}

it('renders headings, lists and code without normalizing the stored document on open', async () => {
  const {change, container, source} = await open(
    '# A decision\n\n- Keep [context](threadnote://memory/example)\n\n```ts\nconst stable = true;\n```\n\n```mermaid\nflowchart LR\n A-->B\n```',
  );
  expect(container.querySelector('h1')?.textContent).toBe('A decision');
  expect(container.querySelector('li')?.textContent).toContain('Keep context');
  expect(container.textContent).not.toContain('memory_id');
  expect(change).not.toHaveBeenCalled();
  expect(container.textContent).toContain('Mermaid');
  expect(container.textContent).toContain('A-->B');
  expect(container.querySelector('iframe')).toBeNull();
  expect(source()).toBeNull();
});

it.each([
  'a*b*c [x] a_b page=2&lang=en',
  'See https://example.com/a_b for it, www.example.com and `https://example.com` too',
  'Applies to: src/a_b.ts\nInvariant: a = b & c\n',
  '- item\n- [docs](https://example.invalid/a_b?page=2&lang=en)\n\n**Bold** and a*b',
  '* item\n* other',
  '\nSpace around the text.\n\n',
])('changes nothing but the typed words in %j', async body => {
  const {change, container, header, source} = await open(body);
  expect(source()).toBeNull();
  expect(change).not.toHaveBeenCalled();
  await typeAtEnd(container, ' Checked & [x] __init__.py.');
  expect(change).toHaveBeenLastCalledWith(
    header + Effect.pipe(body, EffectString.replace(/\s*$/u, ' Checked & [x] __init__.py.$&')),
  );
});

it.each([
  'Exported in src/requests/__init__.py and __version__.py',
  'Use <name> and {x}',
  '## Title\n- a list without a blank line before it',
  '| a | b |\n| --- | --- |\n| 1 | 2 |',
])('opens text that the rich editor would change as source: %j', async body => {
  const {change, source} = await open(body);
  expect(source()?.value).toBe(body);
  expect(change).not.toHaveBeenCalled();
});

it('keeps the names that are typed into a new note', async () => {
  const {change, container, header} = await open('');
  await typeAtEnd(container, 'See __init__.py and _private_ & a=b');
  expect(change).toHaveBeenLastCalledWith(`${header}See __init__.py and _private_ & a=b`);
});

it('checks the text again when the user goes back from the source', async () => {
  const {container, change, header, source} = await open('Plain');
  const button = (name: string) =>
    EffectArray.filter([...container.querySelectorAll('button')], element => element.textContent === name)[0];
  await act(async () => button('Markdown source')?.click());
  const area = source()!;
  await replaceText(area, 'See __init__.py');
  await act(async () => button('Rich text')?.click());
  expect(source()?.value).toBe('See __init__.py');
  expect(change).toHaveBeenLastCalledWith(`${header}See __init__.py`);
});

it('keeps the text of a table cell when the user goes to the source', async () => {
  const {container, source} = await open('| a | b |\n| - | - |\n| 1 | 2 |');
  const cell = container.querySelector<HTMLElement>('td [contenteditable]')!;
  await act(async () => cell.focus());
  await act(async () => {
    getNearestEditorFromDOMNode(cell)?.update(() => $getRoot().selectEnd().insertText(' more'), {discrete: true});
  });
  const button = EffectArray.filter(
    [...container.querySelectorAll('button')],
    element => element.textContent === 'Markdown source',
  )[0];
  await act(async () => {
    button.focus();
    button.click();
  });
  expect(source()?.value).toContain('1 more');
});

it.each([
  ['One\r\n\r\nTwo', 'One\n\nTwo\nmore', 'One\r\n\r\nTwo\r\nmore'],
  ['A\nb\r\nc\nd', 'A\nb!\nc\nd', 'A\nb!\r\nc\nd'],
])('keeps the stored line ends of %j', async (body, edited, expected) => {
  const {change, header, source} = await open(`<b>${body}`);
  await replaceText(source()!, `<b>${edited}`);
  expect(change).toHaveBeenLastCalledWith(`${header}<b>${expected}`);
});
