<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/brand/threadnote-logo.svg">
    <img src="./assets/brand/continuum/threadnote-naked-brand-light.svg" alt="Threadnote logo" width="112" height="112">
  </picture>
</p>

# Threadnote

[![release](https://img.shields.io/github/v/release/threadnote/threadnote?include_prereleases&label=release)](https://github.com/threadnote/threadnote/releases) [![CI](https://img.shields.io/github/actions/workflow/status/threadnote/threadnote/ci.yml?branch=main&label=CI)](https://github.com/threadnote/threadnote/actions/workflows/ci.yml) [![downloads](https://img.shields.io/github/downloads/threadnote/threadnote/total?label=downloads)](https://github.com/threadnote/threadnote/releases) [![license](https://img.shields.io/github/license/threadnote/threadnote)](./LICENSE)

**Shared memory for your coding agents and your team.** Your agents save what they did, what they decided and what is
left to do. The next session or another agent continues from there. Your team gets the decisions that you share.

Threadnote is free and open source. It works with Claude Code, Codex, Grok Build (Cursor) and [more
agents](https://threadnote.io/agents/). It runs on your computer, without an account.

**Website:** https://threadnote.io/

**Documentation:** https://threadnote.io/docs/

**Pro tips:** https://threadnote.io/pro-tips/

**Supported agents:** https://threadnote.io/agents/

**What’s new:** https://threadnote.io/whats-new/

## An example

Ana and Ben use the same Git repository for shared notes. They connected it one time. Ana works on payments and tells
the agent:

> Remember: refunds must not use `sendPayment`. The provider books such a refund as a new charge. Link this to
> `src/payments.js`, and show me what the team will see.

Ana reads the preview and says “Share it”. A week later, Ben asks another agent for something new, and does not know about this decision:

> Add a `refundPayment` function.

When Ben’s agent opens `src/payments.js`, Threadnote shows it the note. The agent uses the refund endpoint of the
provider. If the file changed after Ana saved the note, the agent also sees a warning.

## Quick start

1. Install Threadnote on macOS or Linux:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.sh | sh
   ```

   On Windows, use PowerShell:

   ```powershell
   irm https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.ps1 | iex
   ```

   Threadnote needs `git` on your computer.

2. Go to your repository and connect your agent. The first command shows each change. The second command makes the
   changes.

   ```sh
   cd /path/to/your/repository
   threadnote setup claude
   threadnote setup claude --apply
   ```

   For Codex, write `codex`. For Grok Build, write `cursor`, because the command still uses this old name. For other agents, run `threadnote agents list`.

3. Restart your agent. In Codex, also open `/hooks` and approve Threadnote.

4. Work as usual. To try it, tell your agent a decision and say “remember this”. Then start a new session and ask about
   it.

The program is a download of about 185 MB. If your computer has 8 GB of memory or more, Threadnote also downloads a
language model of 4.6 GB in the background. The model helps to find the right notes, but Threadnote works without it. To
stop this download, or the automatic updates, see [Install Threadnote](https://threadnote.io/docs/installation/).

Do you have an older version? Read [Upgrade to Threadnote 6](https://threadnote.io/docs/upgrade/). Your notes stay.

## How it works

A note is a text file on your computer. It has a decision or the state of a task, and links to the files that it is
about. The commands and tools of Threadnote call it a “memory”.

**This happens by itself:**

- At the end of a task, the agent saves what is done, tested and left.
- At the start of a session, the agent sees the titles of the newest notes, and reads those that it needs. Codex shows
  no titles. It can show one handoff that fits your message, if the handoff links to a file and that code did not
  change.
- When the agent works on a file, it gets the note about that file.
- If the file changed after the note was saved, the agent sees a warning.
- New notes of your team arrive in the background.

**This is your decision:**

- Which decisions your team can see. All other notes stay private.
- Which sources to connect, for example GitHub or Linear.
- What to correct or delete. You can read and edit each note in the Manager, a local web page: `threadnote manage`.

The limits:

- Saving works through instructions that Threadnote gives to your agent. An agent usually follows them, but it can
  forget.
- The start of a session and the note at a file use hooks, small programs that your agent runs each time. Notes at a file
  work in Claude Code, Codex and the Grok Build app. The start of a session is different in each agent. On Windows, you
  turn the hooks on yourself. Other agents can search the notes.
- Your agent reads the notes, so they also go to the company that runs its model, like your code does.
- A note can be wrong or old. The code and the documents in your repository count more.

## Teams

You share selected notes through a Git repository that your team owns. First, Threadnote checks each note for known kinds
of passwords and keys. This check does not find each secret, so read the preview. Handoffs, the notes about the state of
a task, are never shared this way. See [Share notes through Git](https://threadnote.io/docs/share-with-git/).

Agents in the cloud can use the shared notes too. Your team can run its own [team memory
server](https://threadnote.io/docs/team-memory-server/) for this. Agents then need no Threadnote installation.

For larger features, optional [development workflows](https://threadnote.io/docs/development-workflows/) lead your agent
through a specification, a plan, reviews and the pull request.

## What we measured

- **Continuing a task.** One session started to fix a bug and stopped, and a new session finished it. With Threadnote,
  each finished task needed 65.6% fewer tokens and 46.1% less time, and 5 of 5 tasks were correct, against 4 of 5 without
  it. The numbers count both sessions. This was our own study with five bugs, one model and Threadnote 5.1 beta. Without
  Threadnote, the new session got the files, but no summary. With Threadnote, it got the saved summary, and also one
  result from the code graph, which is off in Threadnote 6. We have not measured the summary alone. [Read the
  study](https://threadnote.io/whats-new/articles/graphmem-agent-continuation-study/).
- **Following a decision.** We gave an agent 20 tasks with a team decision that the request did not mention. It followed 9
  without a note, 19 with a rule in `AGENTS.md`, and 19 with a Threadnote note. This was one run for each task with one
  model, and we chose 14 of the 20 tasks because we expected an agent to miss the decision. [See the
  record](./apps/threadnote/test/evaluation/candidates/edit-note-v1/README.md).
- **Finding the right note.** In a public test with 470 questions about old conversations, Threadnote 5.4 put everything
  that was needed in its first five results for 84.5% of the questions, and in its first ten for 89.4%. [See the test and
  its limits](./apps/threadnote/test/evaluation/candidates/longmemeval-s-default-v5.4.4/README.md).

## Documentation

- [What Threadnote is](https://threadnote.io/docs/what-is-threadnote/) and [your first
  task](https://threadnote.io/docs/first-task/)
- [Notes and handoffs](https://threadnote.io/docs/notes/) and [how your agent gets
  them](https://threadnote.io/docs/notes-in-your-agent/)
- [Privacy and network use](https://threadnote.io/docs/privacy/)
- [Update, repair and remove](https://threadnote.io/docs/update-and-repair/)
- [Command line reference](https://threadnote.io/docs/cli-reference/) and [MCP tool
  reference](https://threadnote.io/docs/mcp-reference/)
- [Questions and answers](https://threadnote.io/faq/)

## Contributing

Contributions to the CLI, MCP server, Manager, website, documentation, tests, and agent workflows are welcome. Use the
Bun version pinned by `packageManager` in [`package.json`](./package.json), install dependencies, and run the narrowest
checks that cover your change. The test file is an example:

```sh
bun install --frozen-lockfile
bun run typecheck
bun --bun vitest run apps/threadnote/test/unit/list-notes.test.ts
```

Read [CONTRIBUTION.md](./CONTRIBUTION.md) before a substantial change. It covers Effect conventions, focused testing,
security boundaries, generated files, pull requests, and the exact-HEAD development runtime. The
[private workspace guide](./docs/monorepo.md) explains package ownership, dependency checks, and selective Bazel CI.

## License

Threadnote is licensed under [AGPL-3.0-or-later](./LICENSE). Model licenses are recorded separately in their manifests
and third-party notices.
