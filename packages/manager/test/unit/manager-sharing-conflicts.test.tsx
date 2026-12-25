// @vitest-environment happy-dom
import React, {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {assert, afterEach, describe, expect, it, vi} from 'vitest';
import {ManagerDialogProvider} from '../../src/dialog.js';
import {ConflictResolver} from '../../src/sharing_conflicts.js';
import {SharingPanel} from '../../src/sharing_view.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';
import {Array as EffectArray, Option as EffectOption} from 'effect';

vi.mock('../../src/memory_editor.js', () => ({
  MemoryEditor: ({content, onChange}: {content: string; onChange: (value: string) => void}) => (
    <>
      <textarea aria-label="Resolution draft" value={content} readOnly />
      <button onClick={() => onChange(content + '\nMerged edit')}>Edit draft</button>
    </>
  ),
}));
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function render(node: React.ReactNode) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<ManagerDialogProvider>{node}</ManagerDialogProvider>));
}
function button(label: string) {
  const match = EffectOption.getOrUndefined(
    EffectArray.findFirst(
      Array.from(document.querySelectorAll('button')),
      __effectArrayValue =>
        !!(item =>
          Effect.pipe(
            item.textContent,
            effectOptionalString =>
              effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
            effectOptionalString =>
              effectOptionalString == null
                ? undefined
                : Effect.pipe(effectOptionalString, EffectString.startsWith(label)),
          ))(__effectArrayValue),
    ),
  );
  if (!match) throw new Error('Button not found: ' + label);
  return match;
}
const conflict = {
  id: 'team:durable/projects/demo/note.md',
  team: 'team',
  relativePath: 'durable/projects/demo/note.md',
  uri: 'threadnote://user/test/memories/shared/team/durable/projects/demo/note.md',
  revision: 'reviewed-revision',
  status: 'modified',
  reason: 'Changed',
  hasLocalContent: true,
  hasSharedContent: true,
  localContent: 'MEMORY\nkind: durable\nstatus: active\n\nLocal version.',
  sharedContent: 'MEMORY\nkind: durable\nstatus: active\n\nShared version.',
  diff: '-Local version.\n+Shared version.',
  canKeepLocal: true,
  canUseShared: true,
  canMerge: true,
  readOnly: false,
};
describe('Sharing conflict resolution', () => {
  it('shows both versions and applies only an explicit choice bound to the reviewed revision', async () => {
    const calls: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        if (init.body) calls.push(JSON.parse(init.body));
        return new Response(JSON.stringify(init.body ? {} : conflict));
      }),
    );
    const resolved = vi.fn(async () => undefined);
    await render(<ConflictResolver id={conflict.id} onClose={() => undefined} onResolved={resolved} />);
    expect(document.body.textContent).toContain('Local version.');
    expect(document.body.textContent).toContain('Shared version.');
    expect(button('Choose a resolution').disabled).toBe(true);
    expect(calls).toHaveLength(0);
    await act(async () => button('Keep local').click());
    await act(async () => button('Keep local and share').click());
    expect(calls).toEqual([{id: conflict.id, revision: 'reviewed-revision', resolution: 'local', confirm: true}]);
    expect(resolved).toHaveBeenCalledOnce();
  });
  it('keeps the manual draft visible when a newer version blocks resolution', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_url, init) =>
          new Response(JSON.stringify(init.body ? {error: 'This conflict changed after you opened it.'} : conflict), {
            status: init.body ? 409 : 200,
          }),
      ),
    );
    const resolved = vi.fn(async () => undefined);
    await render(<ConflictResolver id={conflict.id} onClose={() => undefined} onResolved={resolved} />);
    await act(async () => button('Edit resolution').click());
    await act(async () => button('Edit draft').click());
    await act(async () => button('Save and share resolution').click());
    expect(document.body.textContent).toContain('changed after you opened it');
    expect(requiredTextarea('[aria-label="Resolution draft"]').value).toBe(conflict.localContent + '\nMerged edit');
    expect(resolved).not.toHaveBeenCalled();
    expect(button('Reload versions')).toBeDefined();
  });
  it('lets a read-only team take a shared version with another memory identity, and edit nothing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ...conflict,
              identityConflict: 'changed',
              canUseShared: true,
              canKeepLocal: false,
              canMerge: false,
              readOnly: true,
            }),
          ),
      ),
    );
    await render(<ConflictResolver id={conflict.id} onClose={() => undefined} onResolved={async () => undefined} />);
    expect(button('Use shared').disabled).toBe(false);
    expect(button('Keep local').disabled).toBe(true);
    expect(button('Edit resolution').disabled).toBe(true);
    expect(document.body.textContent).toContain('another memory at this path');
  });
});

function requiredTextarea(selector: string): HTMLTextAreaElement {
  const element = document.querySelector(selector);
  assert(element instanceof HTMLTextAreaElement, `Missing textarea: ${selector}`);
  return element;
}

it.each([
  {name: 'shows nothing', status: 200, body: {conflicts: []}, alerts: 0},
  {name: 'reports an unreadable team file', status: 500, body: {error: 'Could not parse teams file'}, alerts: 1},
])('$name without a connected team', async ({status, body, alerts}) => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), {status}));
  await render(<SharingPanel shares={[]} onChanged={async () => undefined} onBrowse={() => undefined} />);
  expect(document.querySelectorAll('.sharing-conflicts')).toHaveLength(alerts);
  expect(document.querySelectorAll('[role="alert"]')).toHaveLength(alerts);
});
