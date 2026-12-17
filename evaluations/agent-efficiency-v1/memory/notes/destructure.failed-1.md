Props destructure scope tracking in compiler-sfc

`definePropsDestructure.ts` rewrites references to destructured props into `__props.x`. It does this with its own scope stack, separate from the expression walker in `compiler-core/src/babelUtils.ts` (`walkIdentifiers`). That walker handles template expressions. A scope fix in one file does not carry over to the other, so check both when you change scoping.

How it works: `pushScope` creates scopes with `Object.create(parent)`. A binding set to `false` marks a local shadow. A prop is `true`, and an identifier is rewritten only when `currentScope[name]` is truthy. `excludedIds` stops binding sites themselves from being rewritten. `walkScope` registers the lexical declarations of a block. `walkFunctionScopeVarDeclarations` hoists `var` to the function scope. Both are called from `enter`.

Easy to miss:
- A `CatchClause` body is a `BlockStatement`, so it already gets its own scope from the generic block branch. Registering the body's declarations in the catch-param scope breaks parameter defaults. In `catch ({a = message}) { const message }`, the default must still see the prop.
- Catch params can be destructured, so use `extractIdentifiers`, not an Identifier check.
- Switch cases share one lexical scope, and a declaration in one case is visible in the others. The discriminant is outside that scope. For that reason the declarations are registered when the first `SwitchCase` is entered, not when the `SwitchStatement` is entered.
- Other statement forms may have the same gaps (labeled statements, class bodies, `for` heads). I did not check them.

Reproduction: I compiled an SFC with `compile()` from the spec file and inspected the output for stray `__props.message`. I did not run it in a browser.

Tests: run `npx vitest run packages/compiler-sfc/__tests__/compileScript/definePropsDestructure.spec.ts` from the repo root. Running vitest from inside `packages/compiler-sfc` fails with a missing setup-vitest.ts. I ran only this spec file, not the whole compiler-sfc suite.
