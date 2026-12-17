Resolve the issue below in the repository in the current directory. Change the code so that the issue is fixed, and check your change as you would before you open a pull request. Do not commit.

To run tests, use `npx vitest run <path of a test file>` from the root of the repository. Test files are in `__tests__/` folders under `packages/vite/src/` and end in `.spec.ts`.
Before you finish, run the tests that cover your change this way and make them pass.

# Pass filenames including queries to `renderBuiltUrl` like <8.3.0

made filenames passed to `renderBuiltUrl` not to contain the queries (and hashes). But Vinext returns URL containing queries from `renderBuiltUrl` and that causes final URL to be like `asset.svg?dpl=id?marker=value` ( it was `asset.svg?dpl=id&marker=value` as the query injection was handled by `renderBuiltUrl`).

To fix this we need to either:

- pass a new param to `renderBuiltUrl` that contains queries / hashes
- include queries / hashes in the `filename` param of `renderBuiltUrl` as before

Another thing we need to decide is whether this query handling should exist on Rolldown (/ Rollup) side, or be handled by `urlId`.
