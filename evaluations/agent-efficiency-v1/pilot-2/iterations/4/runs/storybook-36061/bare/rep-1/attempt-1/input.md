Resolve the issue below in the repository in the current directory. Change the code so that the issue is fixed, and check your change as you would before you open a pull request. Do not commit.

To run tests, use `npx vitest run <path of a test file>` from the root of the repository. Test files are beside the source files and end in `.test.ts` or `.test.tsx`. The packages are already compiled. Run `corepack yarn nx run-many --targets compile --no-cloud` again only when you change a package that another package uses.
Before you finish, run the tests that cover your change this way and make them pass.

# [Bug]: Source code transform is applied twice on docs pages

### Describe the bug

I found what I think is a bug in the docs addon where the source code transform is applied twice.

See  for a reproduction. Look at the `CustomCSSWithSourceTransform` story to see the displayed source code.

### Reproduction link

### Reproduction steps

1. Click the "SimpleComponent > Docs" link in the Storybook menu
2. Scroll down to the "Custom CSS With Source Transform" story
3. Expand the example code block if necessary (click "Show code")

Result: The source code has a style block prepended twice, indicating the transform has been applied twice
Expected Result: The source code should have the style block prepended once, indicating the transform has been applied only once.

You can see the transform is only applied once as expected on the individual "Custom CSS With Source Transform" story page under the "Code" tab.

### System

```bash
➜ npx storybook info

│  Storybook Environment Info:
│

│  System:
│  OS: macOS 15.7.1
│  CPU: (12) arm64 Apple M2 Pro
│  Shell: 5.9 - /bin/zsh
│  Binaries:
│  Node: 26.4.0 - /Users/mnoble/.volta/tools/image/node/26.4.0/bin/node
│  Yarn: 1.22.22 - /Users/mnoble/.volta/tools/image/yarn/1.22.22/bin/yarn <-----
│  active
│  npm: 11.17.0 - /Users/mnoble/.volta/tools/image/node/26.4.0/bin/npm
│  pnpm: 10.27.0 - /Users/mnoble/.volta/bin/pnpm
│  Browsers:
│  Chrome: 151.0.7922.110
│  Firefox: 130.0
│  Safari: 18.6
│  npmPackages:
│  @storybook/addon-a11y: ^10.4.6 => 10.4.6
│  @storybook/addon-docs: ^10.4.6 => 10.4.6
│  @storybook/addon-links: ^10.4.6 => 10.4.6
│  @storybook/react-vite: ^10.4.6 => 10.4.6
│  eslint-plugin-storybook: ^10.4.6 => 10.4.6
│  storybook: ^10.4.6 => 10.4.6
```

### Additional context

_No response_
