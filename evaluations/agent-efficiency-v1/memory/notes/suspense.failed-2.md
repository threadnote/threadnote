KeepAlive unmount and Suspense early-return pitfalls

KeepAlive (`packages/runtime-core/src/components/KeepAlive.ts`) caches vnodes by key and marks the mounted ones with `COMPONENT_SHOULD_KEEP_ALIVE` and `COMPONENT_KEPT_ALIVE`. On unmount it clears those flags with `resetShapeFlag` so the child is really unmounted instead of being deactivated into the storage container. `onBeforeUnmount` finds the current entry by comparing `type` and `key`, then clears the flag on `getInnerChild(instance.subTree)`.

The easy-to-miss part is that `subTree`, the cached vnode, and the vnode that is actually mounted can be three different objects. `SuspenseImpl.process` returns early when `parentSuspense.deps > 0`, meaning an ancestor boundary is pending. It adopts the new vnode as `suspense.vnode` but never patches it. `suspense.activeBranch` still points at the mounted vnode, while `subTree.ssContent` is a never-mounted copy. So any code that resets or inspects flags through `subTree` can touch the wrong vnode. `pruneCacheEntry` has had the same kind of bug. If you change flag handling, check both paths.

**Reproduction.** Nest an outer Suspense, then a component containing KeepAlive, then an inner Suspense, then a child. Switch the outer Suspense to an async-setup component so it goes pending. While it is pending, change a prop that re-renders KeepAlive. Let the async component resolve. The child's `onUnmounted` should fire. The regression test at the end of `KeepAlive.spec.ts` does this with `timeout()` and a `calls` array. I confirmed it fails with the source change stashed.

**Tried or considered.** Resetting `suspense.activeBranch` instead would also work, but I did not pursue it.

**Running tests.** Run `npx vitest run packages/runtime-core/__tests__/components/KeepAlive.spec.ts` from the repo root. Running it from a subdirectory fails with "no tests". The Suspense spec in the same folder is worth running too. macOS `sed -i` needs an argument, so use the Edit tool instead.
