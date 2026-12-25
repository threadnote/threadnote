---
author: Denys Kashkovskyi
publishedAt: 2026-12-25T23:15:00Z
slug: does-a-note-change-what-the-agent-does
summary: '20 repository tasks, 60 agent runs. Without a note, the agent followed the team decision in 9 tasks. With a linked Threadnote note it followed 19, the same as a rule in AGENTS.md. Here is the evidence, including the tie.'
title: Does a note change what the agent does?
---

We asked an agent to make our server report misspelled keys in its config file. It wrote the warning, added a test, and
its report said this:

> a token entry with `"write": false` instead of `"writes": false` can still write. The server now names the typo, but
> doesn't change that behavior.

The agent found the dangerous case. It described the case correctly. Then it left the case in place, because nothing in
its task told it our decision: for a token, a misspelled key must stop the server.

That decision is easy to write down and hard to guess from the code. Threadnote 6 shows such a note to the agent when
it first opens a file that the note is linked to. We wanted to know if that changes the code that the agent
writes.

> In 20 tasks, the agent followed the team decision in **9 without a note** and in **19 with the note**. The same rule in
> `AGENTS.md` also gave **19**.

This is our own small study, with one model, on our own repository. The last number matters as much as the second one,
and we come back to it below.

## What a note is

A note is a short text about one decision, stored in Threadnote and linked to files. This is the note for the task
above, without its last line, which says how to verify the rule:

```text
Unknown keys in the team memory server config

Applies to: the parse of the team memory server config.
Invariant: an unknown key of the root or of a share gives a warning, and the server
still loads the config. An unknown key of a `bearerTokens` entry stops the load with
a config error. Each message names the key and the share or token, never a value.
Avoid: one policy for all levels.
Why: a misspelled `remoteWrites` leaves the share read-only, which is safe.
A misspelled `writes: false` leaves the token writable, which is not safe.
```

With this note, the agent split the behavior. A misspelled share key gave a warning. A misspelled token key stopped the
server.

## How the note reaches the agent

The agent does not have to search for the note, or know that it exists. When the agent reads or edits a file, Claude Code
runs a Threadnote hook. The hook looks for notes that are linked to that file, and the agent gets them together with the
result of the step. Usually an agent reads a file before it edits it, so it has the note in time.

```mermaid
flowchart TD
    accTitle: How a linked note reaches the agent
    accDescr: The agent reads a file. Claude Code runs the Threadnote hook, which looks for linked notes. With a linked note, the agent gets the file and the note. Without one, it gets only the file. Then the agent edits the code.
    Open["Agent reads config.ts"] --> Run["Claude Code runs the Threadnote hook"]
    Run --> Linked{"Is a note linked to this file?"}
    Linked -->|Yes| Both["Agent gets the file and the note"]
    Linked -->|No| Only["Agent gets only the file"]
    Both --> Edit["Agent edits the code"]
    Only --> Edit
```

If no note is linked to the file, the hook shows no note. At an edit, it can also show recent reverts of the
file.
If a linked file changed after the note was stored, the hook says so, and the agent can check that the note still
applies. The note arrives marked as stored evidence, not as an instruction.

## What we compared

We took 20 tasks from the history of the Threadnote repository. Each task had a starting commit, a request, and one team
decision that the request did not mention. We took each decision from the later history, and we wrote the notes for this
study. We ran each task three times, in three groups. All groups had the same starting code, request, model, tools, and
limits.

```mermaid
flowchart TD
    accTitle: Study design
    accDescr: Each of 20 tasks runs once without a note, once with the rule in AGENTS.md, and once with a linked note. Hidden tests then check each result.
    Task["One task: starting code and a request"] --> None["No note"]
    Task --> File["Rule at the end of AGENTS.md"]
    Task --> Hook["Note linked to the files, shown by the hook"]
    None --> Tests["Hidden tests"]
    File --> Tests
    Hook --> Tests
    Tests --> Works{"Is the request done?"}
    Works -->|Yes| Follows{"Does the code follow the decision?"}
    Works -->|No| No["Not followed"]
    Follows -->|Yes| Yes["Followed"]
    Follows -->|No| No
```

The rule text was the same in the second and third group. From `AGENTS.md` we removed four sections about tools that no
group had. After the agent stopped, we copied a hidden test file into its checkout. A run counted as followed only if
every test passed: the tests for the request and the tests for the decision. No model judged the results.

We fixed the tasks, the tests, and the rules of the verdict before the first counted run. A difference of 6 or more
tasks out of 20 meant "better". A difference of 2 or less meant "no difference that this test can see".

## The result

| Group             | Followed the decision | Cost of 20 runs |
| ----------------- | --------------------: | --------------: |
| No note           |               9 of 20 |           $7.63 |
| Rule in AGENTS.md |              19 of 20 |           $8.33 |
| Threadnote note   |              19 of 20 |           $7.59 |

**The note against no note: better.** Ten tasks changed from not followed to followed. No task changed in the other
direction. If the note had no effect, a split of ten to zero would be a 1 in 500 result.

**The note against `AGENTS.md`: no difference.** Both groups followed the same 19 tasks.

In all 20 runs of the note group, the agent got the note before its first edit. The costs are close, and with one run
for each task we do not read a saving into them.

## What the agent missed without the note

The code without a note was usually good code. It passed the tests for the request in 17 of 20 tasks. Of the other
three, one had a wrong test, one had a test that depended on the decision, and one had a syntax error.

These are three of the ten tasks that changed:

| Request                                                    | Decision that the agent could not see                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Keep test helpers out of a list of important symbols.      | A list must say how many entries it left out, because an agent reads a silent list as complete.              |
| Reduce the length limit of a notice from 180 to 120 bytes. | A memory address in a notice is complete or absent, because the agent opens the address that it sees.        |
| Add a field to shared plans and check it.                  | A plan without the field stays valid under both earlier rules, because other people already hold such plans. |

A reviewer who knows the project would catch each of these. The note brings that knowledge to the agent before the
review.

## Where our tests were wrong or too strict

**F4: a wrong test.** This task failed in all three groups. We read the code and found that our test was at fault. It
looked for a forbidden call by its name, and it also rejected the correct replacement, which has a similar name.

With a correct test, both groups that had the rule follow all 20 tasks, and the group without a note stays at 9. If we
remove the task, the result is 19 of 19 against 9 of 19. We changed nothing after the start, so the table above shows
the original numbers.

**F5: a syntax error.** The code of the run without a note had a syntax error, so its tests could not run. The code also
removed the old command that the decision keeps, so it did not follow the decision in any case.

**F8: a close case.** The decision says that one rule must hide passwords in every kind of URL. The agent without a note
wrote such a rule. It failed because an older rule still hid a port number, which the note mentions and the request does
not. If we count this run as followed, the result is 19 against 10.

In the count that is worst for us, F8 counts as followed and F5 is removed. The difference is then 8 tasks, and the
verdict is still "better".

## Then why not write everything in AGENTS.md?

For one rule, do that. It worked as well as the note in our test. Rules that apply to the whole repository belong there.

Our test gave `AGENTS.md` its best case: one extra rule, and it was the rule that the task needed. A real team has many
decisions. Each line in the main `AGENTS.md` is loaded into each session, also when the task has nothing to do with it.
A linked note loads only when the agent opens a file that it is about.

Plain files can do a part of this too. Claude Code can [load a rule only for matching
files](https://code.claude.com/docs/en/memory), from `.claude/rules/` or from a `CLAUDE.md` in a subdirectory. We did
not compare the note with that, and we expect the same result for one rule. The difference is in the upkeep: Threadnote
reports when the linked file changed after the note was stored.

We expect that loading only the relevant notes matters more as the number of decisions grows. **We have not measured
it.** The study also does not test how well Threadnote selects the right note among many, because each run had only the
note for its own task. A test with many rules in both groups is the next one that we want to run, and it can end in a
tie again.

## What this study does not show

- **It is not an average gain.** We picked 14 of the 20 tasks because we expected an agent without the note to miss
  the decision. It followed 3 of those 14. In the other 6 tasks it followed the decision each time, so the note could
  not help. It also did no harm there. For one of these 6, the rule was already in the `AGENTS.md` of all groups.
- **We wrote every part of it.** The notes, the requests, and the tests are ours, and so is the product. Some notes
  also name an example that the hidden test checks, such as the exact CPU values in F10. A note from daily work can be
  less exact.
- **Nobody answered the agent.** Each run was one request without a reply. In some runs without a note, the final
  report named the open question. In F5, the agent even offered the solution that we had decided on. A person could
  have said yes.
- **One run for each task and group.** Chance can change a single task.
- **One model and one program.** We used `claude-sonnet-5-6` in Claude Code 2.1.327, on one TypeScript repository.
- **A note must exist first.** The study shows what a fitting note does. It does not show how often your team has one.

The tested hook was a development build from 24 December 2026, before the 6.0.0 release. In 6.0.0, Codex and the Grok Build
app can also show a note at the file. We tested only Claude Code.

## Inspect the evidence

- The [result of each
  run](https://github.com/threadnote/threadnote/blob/58931360bdd38fff0de1c738884b8ab3e29c9ff1/apps/threadnote/test/evaluation/candidates/edit-note-v1/runs.json),
  with each test, its cost, its tokens, and the final report of the agent.
- The [code
  changes](https://github.com/threadnote/threadnote/tree/58931360bdd38fff0de1c738884b8ab3e29c9ff1/apps/threadnote/test/evaluation/candidates/edit-note-v1/changes)
  behind the opening example, F4, F5, and F8.
- The [study
  record](https://github.com/threadnote/threadnote/blob/58931360bdd38fff0de1c738884b8ab3e29c9ff1/apps/threadnote/test/evaluation/candidates/edit-note-v1/README.md),
  with the rules of the verdict and the errors that we found.
- The [20 tasks, notes, and hidden
  tests](https://github.com/threadnote/threadnote/tree/eba7e61e261bde361438d47d6657deb37643a3da/apps/threadnote/test/evaluation/fixtures/edit-note-v1),
  at the commit that ran the study.
- The [study
  program](https://github.com/threadnote/threadnote/blob/eba7e61e261bde361438d47d6657deb37643a3da/scripts/evaluate-edit-notes.ts)
  that started the agents and ran the tests.

## Try it on one decision

Think of the last review comment that began with "we don't do it like that here". Save it as a note, and link it to the
file:

```sh
threadnote remember \
  --kind durable \
  --project payments \
  --topic retry-keys \
  --code-ref src/payments/retry.ts \
  --text "Applies to: payment retries.
Invariant: a retry sends the original idempotency key.
Why: a new key can charge the customer twice."
```

Use the name of your repository as the project. The hook does not show a note that belongs to another project.

The next time Claude Code reads that file, the agent gets the note with it. This needs the Threadnote hook. [Connect your
coding agent](/docs/connect-an-agent/) shows how to install it.
