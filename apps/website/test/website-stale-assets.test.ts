import {afterEach, expect, it, vi} from 'vitest';
import {reloadForNewDeployment} from '../src/lib/staleAssets.js';

const missingChunk = new TypeError('Failed to fetch dynamically imported module: /assets/mermaid.js');
const answers = async () => new Response(null);
const neverAnswers = (_: string, {signal}: RequestInit) =>
  new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  {name: 'a missing file', reloads: true},
  {name: 'another error', error: new Error('Parse error'), reloads: false},
  {name: 'a second failure on the same page', stored: '/docs/', reloads: false},
  {name: 'an earlier failure on another page', stored: '/faq/', reloads: true},
  {name: 'blocked storage', storageError: true, reloads: false},
  {name: 'no connection', fetch: () => Promise.reject(new TypeError('Failed to fetch')), reloads: false},
  {name: 'a server that never answers', fetch: neverAnswers, reloads: false},
  {name: 'an error from the server', fetch: async () => new Response(null, {status: 503}), reloads: false},
])('reloads the page only for a new deployment: $name', async ({error, fetch, reloads, storageError, stored}) => {
  const reload = vi.fn();
  const storage = new Map<string, string>();
  const access = <A>(result: A): A => {
    if (storageError) throw new DOMException('Blocked', 'SecurityError');
    return result;
  };
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 0);
    return controller.signal;
  });
  vi.stubGlobal('fetch', fetch ?? answers);
  vi.stubGlobal('window', {
    location: {pathname: '/docs/', reload},
    sessionStorage: {
      getItem: () => access(stored ?? null),
      setItem: (key: string, value: string) => access(storage.set(key, value)),
    },
  });

  expect(await reloadForNewDeployment(error ?? missingChunk)).toBe(reloads);
  expect(reload).toHaveBeenCalledTimes(reloads ? 1 : 0);
  expect([...storage.values()]).toEqual(reloads ? ['/docs/'] : []);
});
