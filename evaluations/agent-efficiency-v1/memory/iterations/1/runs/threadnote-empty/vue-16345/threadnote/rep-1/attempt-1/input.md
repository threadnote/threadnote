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
