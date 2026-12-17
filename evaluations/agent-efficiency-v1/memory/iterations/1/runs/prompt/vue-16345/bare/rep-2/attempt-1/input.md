Resolve the issue below in the repository in the current directory. Change the code so that the issue is fixed, and check your change as you would before you open a pull request. Do not commit.

To run tests, use `npx vitest run <path of a test file>` from the root of the repository. Test files are in the `__tests__/` folder of each package and end in `.spec.ts`.
Before you finish, run the tests that cover your change this way and make them pass.

# Suspense: mounted hooks run twice when a boundary with an out-in transition resolves inside a pending ancestor

### Vue version

3.5.45 (also 3.6.0-rc.15, and `main` as of 2026-11-18)

### Link to minimal reproduction

SFC Playground

### Steps to reproduce

Click "switch to layout B" and read what is printed under it.

The structure is `Transition (out-in) > Suspense (suspensible)` twice, one inside the other:

- the outer boundary switches from layout A to layout B;
- layout B renders its own boundary, whose content is a component with an async `setup()` and an `onMounted` hook.

### What is expected?

The hook runs once, when the page is in the document:

```
page mounted, in document: true
```

### What is actually happening?

It runs twice, the first time before the page is in the document:

```
page mounted, in document: false
page mounted, in document: true
```

With no transition on the inner boundary, or with `mode: 'default'`, the hook runs once.

### System Info

```shell
Reproduces in the SFC Playground (Chromium) and in Node with happy-dom.
```

### Any additional comments?

**Cause.** In `resolve()` (`packages/runtime-core/src/components/Suspense.ts`), a boundary with an active branch and an `out-in` transition on its pending branch takes the `delayEnter` path (added in #9388 for #5844), whose `afterLeave` calls `queuePostFlushCb(effects)`. Further down, the same `effects` are merged into the nearest ancestor that is still pending, which flushes them again when it resolves. `!hasUnresolvedAncestor && !delayEnter` guards the direct flush, but nothing guards the one inside `afterLeave`.

When the active branch is the fallback placeholder (a comment), `remove()` calls `afterLeave` synchronously, so the first run happens inside `resolve()`, while the content is still in the ancestor's hidden container. That is the `in document: false` line.

**Where it shows up.** This is what Nuxt renders for `<NuxtLayout>` and `<NuxtPage>` when `layoutTransition` and `pageTransition` are both `out-in`: every navigation that changes the layout runs the page's `onMounted` twice (nuxt/nuxt#27364, nuxt/nuxt#32371, nuxt/nuxt#30200). The same happens for a child page whose parent page is new, without a layout change.

**Suggested fix.** Find the pending ancestor before the transition handling and let `afterLeave` skip the flush when there is one, since the ancestor owns the effects through the existing merge:

```diff
       } = suspense

+      // a pending ancestor takes the buffered effects (see below) and flushes
+      // them when it resolves: a delayed enter must not flush them as well
+      let pendingAncestor = suspense.parent
+      while (pendingAncestor && !pendingAncestor.pendingBranch) {
+        pendingAncestor = pendingAncestor.parent
+      }
+
       // if there's a transition happening we need to wait it to finish.
       let delayEnter: boolean | null = false
```

```diff
                 MoveType.ENTER,
               )
-              queuePostFlushCb(effects)
+              if (!pendingAncestor) {
+                queuePostFlushCb(effects)
+              }
               // clear el reference from fallback vnode to allow GC after transition
```

With this change on `v3.5.45` the existing Suspense suite passes (132 tests), as do the runtime-core, runtime-dom and vue suites (1252 tests), and two new tests (one and two levels of nesting) fail without it and pass with it.

# Note from an earlier session in this repository

KeepAlive and Suspense: the cached vnode can differ from the mounted one

**How it works.** KeepAlive keeps a `cache` map and a `current` vnode. When its child is a Suspense, `getInnerChild(subTree)` returns `subTree.ssContent`. That is not necessarily the vnode that is mounted. The mounted branch is `suspense.activeBranch`.

**Easy to miss.** `SuspenseImpl.process` returns early when an ancestor boundary is pending (`parentSuspense.deps > 0`). It adopts the new vnode as `suspense.vnode` but never patches it. After that, `instance.subTree.ssContent` is a never-mounted vnode, while the cache and the DOM hold the old, mounted one. Any KeepAlive code that resets flags or reads `.component` through `getInnerChild` can end up acting on the wrong vnode. `pruneCacheEntry` and `onBeforeUnmount` are the known spots. If you change KeepAlive, ask which of the two vnodes the code is touching.

**Reproducing.** The re-render must come from the child's own reactive dependency. Passing a changed prop from the root does not trigger the bug, because the root re-render only patches the pending branch and never touches `Shell`. My first test version passed even without the fix for this reason. A second trap is calling `render(h(Suspense, ...))` directly: there is no effect around it, so refs read in the slot are not tracked. Wrap the Suspense in a component with a `render` function.

The working sequence is:
1. Mount root Suspense > Shell > KeepAlive > Suspense > Tab.
2. Switch the page to an async-setup component.
3. Bump a ref that Shell's render reads.
4. Wait for the async component to resolve.

Check that `onUnmounted` ran, not only `onDeactivated`. The buggy output was two `deactivated` events and no `unmounted`.

**Running tests.** `npx vitest run packages/runtime-core/__tests__/components/KeepAlive.spec.ts`. To confirm a test really covers the bug, run `git stash -q -- packages/runtime-core/src`, run it, then `git stash pop`. The full `packages/runtime-core` run has 1206 tests.

**Tooling.** The repo is on macOS, so BSD `sed` rejects `\n` in replacements. Use Edit or Python for multi-line edits.

**Not tried.** The alternative fix of resetting `suspense.activeBranch` instead of the cached vnode.
