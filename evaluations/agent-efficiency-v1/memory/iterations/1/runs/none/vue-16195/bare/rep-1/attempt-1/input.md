Resolve the issue below in the repository in the current directory. Change the code so that the issue is fixed, and check your change as you would before you open a pull request. Do not commit.

To run tests, use `npx vitest run <path of a test file>` from the root of the repository. Test files are in the `__tests__/` folder of each package and end in `.spec.ts`.
Before you finish, run the tests that cover your change this way and make them pass.

# compiler-sfc: props destructure rewrites the name binding of a named function or class expression

### Vue version

3.5.45

### Link to minimal reproduction

### Steps to reproduce

Compile an SFC that destructures a prop and defines a named function expression or named class expression whose own name matches the prop:

```vue
<script setup>
const { items = [] } = defineProps({ items: Array })
const count = function items(n) { return n <= 0 ? 0 : 1 + items(n - 1) }
const K = class items { static self() { return typeof items } }
</script>

<template>
  <p>count: {{ count(3) }}</p>
  <p>class: {{ K.self() }}</p>
  <p>prop: {{ items.length }}</p>
</template>
```

Or via `@vue/compiler-sfc`:

```js
const { parse, compileScript } = require('@vue/compiler-sfc')

const src = `<script setup>
const { items = [] } = defineProps({ items: Array })
const count = function items(n) { return n <= 0 ? 0 : 1 + items(n - 1) }
const K = class items { static self() { return typeof items } }
</script>
<template><div>{{ count(3) }} {{ K.self() }} {{ items.length }}</div></template>`

const { descriptor } = parse(src)
console.log(compileScript(descriptor, { id: 'test' }).content)
```

### What is expected?

Inside `function items(n) { ... }` and `class items { ... }`, the identifier `items` resolves to the function or class expression itself, shadowing the destructured prop `items`. The template renders `count: 3`, `class: function`, and `prop: 0`.

### What is actually happening?

`compileScript` rewrites `items` inside both expressions to `__props.items`:

```js
const count = function items(n) { return n <= 0 ? 0 : 1 + __props.items(n - 1) }
const K = class items { static self() { return typeof __props.items } }
```

At runtime `count(3)` throws `TypeError: __props.items is not a function` (since the prop is an array), and `K.self()` returns `"object"` instead of `"function"`.

### System Info

```shell
System:
  OS: Linux 6.8
Binaries:
  Node: 26.13.0
npmPackages:
  @vue/compiler-sfc: 3.5.45 (also reproduces on 3.6.0-rc.14 and main @ 8b479a894)
  vue: 3.5.45
```

### Any additional comments?

In `packages/compiler-sfc/src/script/definePropsDestructure.ts`, the `isFunctionType(node)` branch registers parameters via `walkFunctionParams` but does not register `node.id` when `node` is a `FunctionExpression`, and `ClassExpression` does not push a scope for `node.id`.

Credit:
