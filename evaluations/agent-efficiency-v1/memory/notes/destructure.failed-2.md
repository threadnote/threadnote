Props destructure scope tracking in compiler-sfc: gotchas

File: `packages/compiler-sfc/src/script/definePropsDestructure.ts`. Destructured props are rewritten to `__props.x` by a manual scope walk. `currentScope` maps names to true (prop) or false (shadowed). `pushScope(isFunction)` and `popScope` must be paired in `enter` and `leave`. `registerLocalBinding(id, scope?)` marks a shadow. `walkVariableDeclaration` handles `var` by targeting the function scope stack. `walkFunctionScopeVarDeclarations` pre-hoists `var`. `walkScope` registers the declarations directly inside one block or program body.

How it works, and what is easy to miss:
- Scopes are created per AST node type in `enter`, so every new scoping construct needs three things: a push, a registration step, and a matching pop in `leave`. Forgetting the pop leaks shadowing to code after the construct.
- `walkScope` only looks at direct statements of a `BlockStatement`. It does not see `SwitchCase.consequent`. All cases share one scope, so the switch needs its own handling.
- The catch parameter scope and the catch body are separate in JS. Parameter defaults are evaluated before body declarations exist. Do not register body bindings in the parameter scope. The body block gets its own scope through the generic BlockStatement branch.
- Use `extractIdentifiers` for any pattern (catch params, declarations). Don't assume `Identifier`.
- Returning from `enter` without `this.skip()` still lets the walker descend into children. That is intended here.
- Other constructs I did not check: class static blocks, labeled function declarations, and TS `enum` or `namespace` declarations.

Reproduction: I only compiled SFCs and checked the output text. I did not run a browser. Use `compile()` from the spec, which uses `inlineTemplate`. Then assert on `content` and call `assertCode`. `assertCode` writes snapshots, so expect new ones to appear.

Running tests: run vitest from the repo root. Running it from inside `packages/compiler-sfc` fails with a missing `setup-vitest.ts`. Use:
`npx vitest run packages/compiler-sfc/__tests__/compileScript/definePropsDestructure.spec.ts`
