Props destructure scope tracking: gotchas in definePropsDestructure.ts

The rewrite pass in `packages/compiler-sfc/src/script/definePropsDestructure.ts` is a single `walk` over the AST. It keeps a scope stack. A reference is rewritten to `__props.x` only if the current scope still maps the name to a prop. Every construct that introduces bindings must push a scope on `enter` and pop it on `leave`. The two handlers must match exactly or the stack drifts. `walkScope` registers declarations that are direct children of a block. `walkFunctionScopeVarDeclarations` hoists `var` to the function scope.

Easy to miss:
- A catch clause and its body are separate scopes in JS. The body is a `BlockStatement`, which pushes its own scope. Registering body declarations in the catch scope too makes parameter defaults see them, which gives false shadowing.
- Catch params can be patterns. Use `extractIdentifiers`, not an `Identifier` check.
- All `case` clauses in a `switch` share one scope, but the discriminant is outside it. The scope therefore opens on the first `SwitchCase`, not on the `SwitchStatement`, and closes on the last.
- `for` loops and function params have their own handling. When you add a new scoping construct, check both `enter` and `leave`.
- `node.type.startsWith('TS')` nodes are skipped. Don't register type-only names.

Reproducing: I compiled a `<script setup>` with `propsDestructure` through `compileSFCScript` (in `__tests__/utils`) and read the output. My scratch test printed with `console.log`, which vitest hid, so I ended up asserting on the output text instead.

Tests: `npx vitest run packages/compiler-sfc/__tests__/compileScript/definePropsDestructure.spec.ts`, or `packages/compiler-sfc` for the whole package. Run vitest from the repo root. The shell's cwd drifted into `src/script` once, and vitest then found no tests. `assertCode` writes snapshots, so check `git status` for stray `.snap` changes after a run.

My tests only check the compiled text. They don't execute the compiled component, so a runtime `ReferenceError` would need a separate check.
