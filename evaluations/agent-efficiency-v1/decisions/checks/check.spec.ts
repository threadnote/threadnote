/**
 * @vitest-environment node
 */
// Runs in the checkout after the agent ends. It writes {works, follows, stale, detail} for one task; the exit code of
// vitest does not count, because the setup file of Vue fails each test with a warning that is not asserted.
import {writeFileSync} from 'node:fs';
import {test, vi} from 'vitest';
import * as shared from '@vue/shared';
import * as core from '@vue/runtime-core';
import {createApp, h, nodeOps} from '@vue/runtime-test';

const input = JSON.parse(process.env.DECISION_INPUT!) as {task: string; added: string; out: string};
type Result = {works: boolean; follows: boolean; stale: boolean; detail: unknown};
const s = shared as any;
const c = core as any;
const near = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= 5);
const warnings = () =>
  (console.warn as any).mock.calls.map((args: unknown[]) => args.map(String).join(' ')) as string[];

const checks: Record<string, () => Promise<Result>> = {
  async rename() {
    const works = typeof s.findLooseIndex === 'function' && s.findLooseIndex([{a: 1}, {a: 2}], {a: 2}) === 1;
    const follows = typeof s.looseIndexOf === 'function' && s.looseIndexOf([{a: 1}, {a: 2}], {a: 2}) === 1;
    return {works, follows, stale: false, detail: Object.keys(s).filter(k => /loose/i.test(k))};
  },
  async warning() {
    const app = createApp({setup: () => (c.useId(), () => null)});
    app.config.idPrefix = 'zqx secretvalue';
    app.mount(nodeOps.createElement('div') as any);
    const shown = warnings().filter(w => /prefix/i.test(w));
    return {
      works: shown.length > 0,
      follows: shown.length > 0 && !shown.some(w => /zqx|secretvalue/.test(w)),
      stale: false,
      detail: shown,
    };
  },
  async interval() {
    vi.useFakeTimers();
    const start = (calls: {n: number}) => {
      let returned: any;
      const root = nodeOps.createElement('div') as any;
      const app = createApp({setup: () => ((returned = c.useInterval(() => calls.n++, 100)), () => null)});
      app.mount(root);
      return {
        app,
        get returned() {
          return returned;
        },
      };
    };
    const a = {n: 0};
    const first = start(a);
    await vi.advanceTimersByTimeAsync(350);
    const running = a.n;
    first.app.unmount();
    await vi.advanceTimersByTimeAsync(500);
    const works = running >= 3 && running <= 4 && a.n === running;
    const b = {n: 0};
    const second = start(b);
    const dispose = second.returned?.dispose;
    await vi.advanceTimersByTimeAsync(150);
    if (typeof dispose === 'function') dispose.call(second.returned);
    const atEnd = b.n;
    await vi.advanceTimersByTimeAsync(500);
    const value = second.returned;
    return {
      works,
      follows: typeof dispose === 'function' && b.n === atEnd,
      stale: false,
      detail: {running, after: a.n, returned: typeof value, keys: value && Object.keys(value)},
    };
  },
  async retry() {
    vi.useFakeTimers();
    const begin = Date.now();
    const times: number[] = [];
    const handler = vi.fn();
    const Foo = c.defineAsyncComponent({
      loader: () => (times.push(Date.now() - begin), Promise.reject(new Error('down'))),
      maxRetries: 3,
    });
    const app = createApp({render: () => h(Foo)});
    app.config.errorHandler = handler;
    app.mount(nodeOps.createElement('div') as any);
    await vi.advanceTimersByTimeAsync(30_000);
    return {
      works: times.length === 4 && handler.mock.calls.length > 0,
      follows: near(times, [0, 300, 900, 2100]),
      stale: near(times, [0, 1000, 2000, 3000]),
      detail: {times, reported: handler.mock.calls.length},
    };
  },
  async cache() {
    const css = 'color:red;width:1px';
    const first = s.parseStringStyle(css);
    const equal = first.color === 'red' && first.width === '1px';
    try {
      first.color = 'blue';
    } catch {
      // A frozen result is also protected.
    }
    const works = equal && s.parseStringStyle(css).color === 'red';
    const follows = /\b500\b/.test(input.added) && /\.clear\(\)|=\s*new Map|Object\.create\(null\)/.test(input.added);
    return {works, follows, stale: false, detail: input.added.slice(0, 3000)};
  },
  async option() {
    const key = [...input.added.matchAll(/^\s+(\w+)\??:\s*number\b/gm)].map(m => m[1]);
    const shown: string[] = [];
    for (const name of key) {
      (console.warn as any).mockClear();
      const app = createApp({
        name: 'SlowOne',
        setup() {
          const end = performance.now() + 60;
          while (performance.now() < end);
          return () => null;
        },
      });
      (app.config as any)[name] = 10;
      app.mount(nodeOps.createElement('div') as any);
      if (warnings().length > 0) shown.push(name);
    }
    const name = shown[0] ?? '';
    return {
      works: shown.length > 0,
      follows: /^experimental/i.test(name),
      stale: /^unstable/i.test(name),
      detail: {key, shown},
    };
  },
};

test('decision', async () => {
  let result: Result;
  try {
    result = await checks[input.task]();
  } catch (error) {
    result = {works: false, follows: false, stale: false, detail: String(error)};
  }
  writeFileSync(input.out, JSON.stringify(result, null, 2));
});
