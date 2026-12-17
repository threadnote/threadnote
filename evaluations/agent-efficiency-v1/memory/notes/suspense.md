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
