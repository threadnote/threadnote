# Security

Threadnote stores local canonical content under `~/.threadnote` with private directories and files. Every `threadnote://`
identifier is parsed into validated portable segments; traversal, ambiguous encodings, escaping links, and unsupported
file types are rejected.

Writes use per-resource locks, compare-and-swap where replacement semantics require it, a same-directory temporary
file, durable close, and atomic rename. Derived index generations are activated by a checksummed pointer only after
the full generation exists.

Model artifacts are pinned by immutable repository revision, byte count, SHA-256, role, runtime version, and license.
Install and repair extract and verify the core embedding model embedded in the standalone executable. Gemma setup
runs in the background as `docs/local-model-setup.md` describes; other model roles require an explicit selection and
download. Partial downloads are never loaded. Weak recall in the MCP server sends the query and candidate summaries
to the local generation model in the local-model worker, as untrusted data. A decision only selects among offered
candidates; it cannot add a candidate, remove a protected anchor, or change eligibility, scope or authority. A
memory whose text asks to be rated relevant can still promote itself among the offered candidates. See
`docs/local-model-setup.md` for the off switch. Review of session candidates sends the new text and the stored text to
the same worker as untrusted data. A model verdict can never apply to a target with another topic. A crafted text can
push the model to answer `same`, which can turn an update into a duplicate; the review result shows such model
verdicts, and the off switch turns the model comparison off. The llama adapter requests prebuilt binaries and refuses runtime
compilation or implicit binary download.

Share publishing checks the text for known forms of credentials and machine-local paths before writing or pushing;
[Team sharing](share.md) has the list. Handoffs and
preferences are not publishable. Publish order preserves the personal source until the shared canonical write,
verification, git commit, and push succeed.

A personal save is not refused. If the text looks like a credential, Threadnote saves the note and shows a warning that
names only the kind. The note is plain text on your disk, and `read_context` gives it to the agent unchanged.
`threadnote read` also shows the stored text unchanged. In the `full` toolset, the MCP tool `grep` does the same for
each line that matches. Other ways to open a note, such as MCP resources, also show it unchanged. Recall redacts known
forms of credentials, also with the rule of the check before a publish. A credential in the topic or project also stays
in the address of the note. Recall, `threadnote list`, `list_context` and the MCP tool `glob` show this address.

A text can hold only one marker of a private key, or only mention it. Redaction then removes all text after a header, or
all text before an end mark. Threadnote refuses such a text where it blocks secrets.

Obsidian sources require an explicit include allowlist and always exclude `.obsidian/**`, trash, configured Inbox
folders, and managed projection folders. Source traversal rejects symbolic links and vault-boundary escapes. Content is
secret-scanned before the sanitized copy is committed to the native store. External resource URIs impose `external`
authority and `untrusted` trust; source frontmatter cannot elevate either value.

Obsidian projections write only managed paths, preserve edited and unmanaged files by default, and secret-scan each
generated note before atomic replacement. Inbox notes form review candidates but never silently create durable memory.

A scoped graph status keeps the committed part of its repository scan in
`~/.threadnote/indexes/code-graph/repositories/<checkout>/scope-basis`. Each file holds the paths, blob ids and sizes of
the tracked files in one scope of one worktree, including files that the ignore policy excludes from the graph, and the
resolved scope. It never holds file contents. Directories are `0700` and files are `0600`. A file has at most 4 MiB, and
a checkout keeps the newest 32. `threadnote graph purge` removes them with the repository graph.

### Agent hooks run by default

`threadnote install`, `mcp-install <agent> --apply`, `agents install <surface> --apply`, `repair` and `update`, also an
automatic update, add the managed user hooks of each connected agent without a question. They also refresh existing
managed hooks. An agent is connected when the personal home `~/.threadnote` has a user-scope MCP registration for it.
Threadnote adds no hooks automatically for a project registration, for another home, or on Windows. Run
`threadnote install-hooks <agent> --apply` there.

| Agent  | File                                  | Commands and when they run                                                                                                            |
| ------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Claude | `~/.claude/settings.json`             | `session-start-hook` at the session start, `code-brief-hook` before a read, an edit or a Bash call, `test-run-hook` after a Bash call |
| Codex  | `~/.codex/hooks.json`                 | `codex-resume-hook` at a prompt, `code-brief-hook` before a shell command or a patch                                                  |
| Cursor | `~/.cursor/hooks.json`                | `cursor-hook sessionStart` at the session start, `code-brief-hook` after a read, an edit or a shell call                              |
| omp    | `hooks/pre/threadnote.ts` in its root | `session-start-hook` at the session start                                                                                             |

Grok Build also reads the Cursor file and runs `code-brief-hook` from it. In the recorded
sessions of its desktop app, the session start command did not run, because the app sent no `sessionStart`.

While the optional [code graph](code-graph-readiness.md) is on, Threadnote also installs `prefinish-hook`: for Claude and
Codex at the end of a turn, and for Cursor at a prompt and at the end of a turn. Cursor then also gets `test-run-hook`
after a shell call. The graph is off by default. An installation with the graph off removes these entries.

The hook text runs `threadnote` from the `PATH` of the agent, with the permissions of your account. A program with this
name that comes first on that `PATH` runs instead. Codex runs a new or changed hook only after you review it.

When `threadnote` is missing from that `PATH` or fails, a hook command reads the rest of its input, adds nothing and
exits 0, so the agent continues without an error. This needs `sh`, which can be missing on Windows. There, the
commands for the session start and for a Codex prompt, and `code-brief-hook` of Claude and Codex, run without this
protection, and the agent can show an error.

`threadnote install-hooks claude --target cloud --project <repository> --apply` writes hooks to a file of the
repository. `cursor` works in place of `claude`. After a commit, they also run for each other person who uses the
repository and has Threadnote. See [Cloud agents](memory-code-citations.md#cloud-agents).

To turn the hooks off:

- `threadnote install-hooks <agent> --remove --apply` removes the hooks of one agent.
- `threadnote mcp-install <agent> --no-hooks --apply` connects one agent without hooks.
- `threadnote install --no-hooks` applies to all agents. The two `--no-hooks` options keep existing hooks.

Each command records your choice in `~/.threadnote/integrations/hooks.json`. The choice applies to your account, so all
Threadnote homes use it. Install, repair and update then neither add nor refresh hooks for that agent. The file stays
after `threadnote uninstall`, unless you erase the home. To turn hooks on again, run
`threadnote install-hooks <agent> --apply`, or `threadnote install --with-hooks` for all connected agents.

Do not delete the hooks by hand. Threadnote records no choice then, and the next repair or update adds them again. Use the
removal command.

When the choice file is damaged or is a symbolic link, the automatic step changes no hooks and prints a warning, and a
command for one agent fails. `threadnote install --with-hooks` and `threadnote install --no-hooks` replace the file for
all agents.

Earlier versions did not record a removal. The first update to this version therefore adds the hooks again. Remove them
once more to keep them off.

`threadnote doctor` and `threadnote update --status` show the hook state of each connected agent and the command that
changes it. An automatic update shows no output, so it sends one desktop notification when it adds hooks to an agent or
changes the Codex hooks.

Threadnote changes only its own entries. It does not change a file that is not valid JSON or that its owner cannot write.
The automatic step also refuses a hook file that is a symbolic link. It accepts a file in a linked directory. For a
linked `~/.claude/settings.json`, run `threadnote install-hooks claude --apply` yourself: it changes the target and keeps
the link.

### Git history for reverts

The edit hook and recall with path `codeRefs` run one `git log` in your repository to find recent reverts. The repository
is not trusted, so this call:

- runs no signature program, fsmonitor, Git hook, pager, external diff or textconv program;
- allows no transport and no lazy fetch, so a partial clone downloads nothing;
- takes no optional locks, and treats each path as a literal path in the repository;
- stops Git after 900 ms and kills it 100 ms later when it does not stop, so a slow Git costs about one second;
- reads a bounded output.

Commit subjects are data from other people. Threadnote removes control and formatting characters, redacts recognized
secrets and local paths, cuts each subject to 200 characters and marks the lines as untrusted evidence. Redaction is
best effort: a token that a commit author splits on purpose with invisible characters can stay visible, in part or in full.

### Data that the hooks store

The test-run capture hook (`threadnote test-run-hook`) stores only the runner, repo-relative targets, the whole-suite
flag, the exit status and the observation time of a recognized test command. It never stores the command line,
environment values or output. Records live under `~/.threadnote/test-runs` in `0700` directories and `0600` files,
partitioned by HMAC digests of the worktree root and the host session id (keyed by a random per-home secret), and expire
after seven days. The hook prints nothing and fails open. Claude Code runs it. While the code graph is on, Cursor
desktop and Cloud agents and the Grok Build Terminal UI also run it. Threadnote writes managed entries to the user
`~/.cursor/hooks.json`, which desktop agents and the Terminal UI read. A committed `.cursor/hooks.json` makes every
cloud agent in that repository, and [Cursor desktop in a trusted
workspace](./prefinish-check.md#codex-and-cursor-stop-hooks), run its managed hooks. If that file was written with the
code graph on, these include `threadnote test-run-hook` after each shell call and `threadnote prefinish-hook` at each
prompt and at the end of a turn; both fail open when `threadnote` is missing. Cursor-family captures write their own
session boundary. For those hosts, a `matched` record means that the host sent a session id, not that Threadnote
observed a session start. See [Test-run capture](./test-run-capture.md).

The edit hook keeps in the same directory which files and memories it already showed to an agent. Each mark is a small
file. The names have only HMAC digests of the session id, the agent id, and the file path or the memory address. A mark
holds no path, address or text. The marks expire seven days after the last one of the session. The hook writes no production log
entry.

Earlier versions also installed a hook that ran before a compaction. It stored one private handoff memory for each
project, with the topic `auto-precompact`. This memory has the repository name and path, the branch, the commit, the
names of the changed and untracked files, the Git status and the diff statistics. From Cursor it also has the session
id. From Claude Code it also has the session id, the names of used tools and the start of up to five user prompts, at
most 160 characters each. Only recognized secrets were removed from these prompts, so a snapshot can still hold others.

Current versions store no such memory. Install, repair and update remove the old hook entry. For Cursor, they remove
only an entry with the Threadnote marker (`"_threadnote": "managed"`). The commands `threadnote pre-compact-hook` and
`threadnote cursor-hook preCompact` do nothing, so an entry that stays is harmless. After `--no-hooks`, an old entry
stays until you remove or install the hooks. For a committed `.cursor/hooks.json`, run
`threadnote install-hooks cursor --project <repository> --apply` again, with `--target cloud` for hosted Cloud.

Existing snapshots stay and do not expire, and agents can find them with recall. The name of an archived snapshot does
not contain `auto-precompact`, but each snapshot has the line `topic: auto-precompact`. This command lists
all of them. With another Threadnote home, use its path:

```sh
grep -rl '^topic: auto-precompact' ~/.threadnote/data
```

To delete one, put `threadnote://` before the part of its path that starts with `user/`:

```sh
threadnote forget threadnote://user/<user>/memories/handoffs/active/<project>/auto-precompact.md
```

The local search index drops the text soon after the next recall, or at once with `threadnote index rebuild`. For an
archived snapshot, only a recall with `--include-archived` does this. An unused part of an index file can keep old text
for longer.

Some hooks add text to the conversation, so this text goes to the model provider of the agent:

- The session start hooks add the project name, and the addresses and short titles of up to three stored memories of the
  project. A title is at most 80 bytes from the topic or one line of the memory. Titles can come from shared team
  memories that other people wrote. Threadnote redacts the secrets that it recognizes, not all of them. They can also
  add an update line. They can queue a synchronization of the local indexes and the shared memory repositories in the
  background. They can start an automatic update. When automatic updates are off, they still check for a new version
  about once a day.
- `context_brief` without a task returns up to five such titles and addresses. Without `callerCwd` it can use the
  directory where the MCP server started, if that directory is in a Git repository that is not the home directory.
- `context_brief` with a task, and the Codex resume hook, add short parts of stored notes. Threadnote redacts the
  passwords and keys that it recognizes in this text, not all of them. This redaction keeps local paths. Some handoff
  fields omit absolute paths. `read_context` shows the full stored note.
- `code-brief-hook` runs before Claude reads or edits an existing file, and before a Bash call. For a Bash call, it
  reads the text of the command to find the files that it names. It does not run the command and does not store it. It
  never allows or refuses a call. For each file, it adds up to two memories that cite this file, for at most three files
  in one call. The first memory has its title, address, recorded outcome and rule: up to 1,200 characters of the note
  text. The second one has its title and address. The memories can come from shared team memories that other people
  wrote. Threadnote redacts the secrets that it recognizes, removes invisible characters, quotes each line of the note
  and marks the text as untrusted evidence. A handoff, and a memory with topic maintenance, give only a short excerpt. A
  memory that holds a private key gives no text of the note. A decision or a failed outcome can be older than the
  current file. The text says when the edited file changed. For a decision, it also says when another cited file changed
  or was deleted. Before an edit, the hook also adds up to two recent reverts of the file from the local Git history:
  the short commit, the date and the subject. Commit subjects can come from other people.
- A memory that cites one function (`path#name`) stores the name of the function, its lines and a hash of its text, not
  the text. Threadnote parses the file on this computer, in a separate process, and stops it if it takes longer than
  10 seconds. It writes nothing into your source files.
- Threadnote records on this computer which durable notes were used: shown by the edit hook, given with their text by
  `context_brief`, or read with `read_context` or `threadnote read`. Each entry is one empty file in
  `~/.threadnote/note-usage`. Its name has the memory identifier, the kind of the use and the day, and no text, path,
  question or person. One more file has the first day of the record. Entries end after 180 days, and nothing leaves the
  computer. The team memory server records no use. `threadnote context unused --delete-record` deletes the record.
- `codex-resume-hook` uses your prompt to find one handoff to continue, and adds at most 800 estimated tokens from it. It
  stores a hash of this text, so that it does not add the same text again.

The stop hooks of Claude Code, Codex, Cursor desktop, Cursor Cloud and the interactive Cursor CLI (`threadnote
prefinish-hook`) are installed only while the code graph is on. For them, the session partition also holds the HEAD
commit and the time of the session start (for Codex and Cursor, of the first prompt), HMAC digests, keyed by the same
secret, of the paths that were dirty at that time and of the last checked state, a marker for a first timeout, and a
marker that the session stays silent, after a message, a failed baseline or a second timeout. It holds no path and no
file content in clear text, and it expires seven days after the last activity of the session. The hook fails open. The
prompt hooks of Codex and Cursor do not store the prompt for this check.

The hook can give the agent one message per session with repository paths, symbol names and the shared literals. The
agent gets it as additional context in Claude Code, as a continuation prompt in Codex, and as a user prompt in Cursor.
So repository text can reach the agent as a prompt that you did not write. The message first calls this text untrusted,
and it holds no source lines. Each part is bounded. A path is quoted, and a path that is not plain is left out: white
space, quotes, backticks, backslashes, control characters and the characters `< > | ; & % !` are some of the marks that
a plain path cannot have. It also cannot have `$(`. A finding whose name or literal has an invisible character is left
out. A plain path, a name or a literal can still contain words. See [Claude Code Stop
hook](./prefinish-check.md#claude-code-stop-hook) and [Codex and Cursor stop
hooks](./prefinish-check.md#codex-and-cursor-stop-hooks).

The hooks that run by default start Git without a user action, in the directory of the session and under the
configuration of that repository. Each hook turns off these programs for its Git commands:

- the file system monitor command (`core.fsmonitor`)
- the Git hooks of the repository, also those that Git 2.54 and later read from the configuration (`hook.<name>.command`)

The edit hook also runs Git in another worktree when a file of the call is there. It first reads the `.git` files,
without Git, and continues only when they prove that the worktree belongs to the repository of the session. It refuses a
`.git` file that Git could read in another way. A submodule and a main checkout with `--separate-git-dir` give no such
proof, so the hook shows nothing for them from another worktree. It also turns off the Git hooks that the configuration
of that worktree names. The hook itself runs no Git command in another repository. But Git also checks the submodules of
the worktree, and for that it uses the configuration of each submodule.

Each hook also allows Git no transport protocol, so a partial clone fetches no missing object and Git starts no transport
program. Only the background sync of your shared memory repositories, which a hook can start, uses the network with your
own Git environment.

The baseline and the stop check also do not run Git inside submodules.

Two effects remain:

- Git can refresh its index, and then it takes the index lock for a moment.
- A content filter (`clean` or `process`) that the Git configuration of the repository, or of a submodule, defines can run
  in a session without a user action. Threadnote keeps filters active, because Git LFS needs them.

A normal `git clone` does not bring such a configuration. An unpacked archive or a copied folder with its own `.git`
directory can. Do not start a session in a repository whose Git configuration you do not trust.

### Network, telemetry and releases

The manager binds to loopback, uses a per-process bearer token, and never exposes a model or memory server. MCP uses
stdio. Threadnote has no background daemon, listening storage port, or native HTTP MCP endpoint.

Anonymous operational telemetry is disabled by default and requires explicit persisted consent. It exports only a
separate allowlisted diagnostic span for each eligible CLI command and MCP tool—including duration, bounded process
memory, phase/state observations, and safe typed failures—and never the application's Effect span tree, logs,
arguments, payloads, content, paths, exception messages, or stacks. There is no persistent installation identifier;
correlation uses a random agent-session alias. `DO_NOT_TRACK=1` and `THREADNOTE_TELEMETRY=0` are kill switches. The
complete data and destination contract is documented in [Optional anonymous telemetry](./telemetry.md).

Official standalone installs and updates accept only immutable GitHub releases and verify the archive SHA-256 before
extraction. macOS additionally requires valid code signatures during installation and Apple notarization acceptance
before publication. Windows 4.6 archives are explicitly marked unsigned; the PowerShell installer and updater warn
before activation and rely on the immutable GitHub release plus its verified SHA-256 checksum. Windows may therefore
show a SmartScreen warning. Linux uses the same GitHub immutability and checksum trust root without an OS code
signature. The repository's release authority is intentionally trusted: this model detects corrupted, substituted,
or mutable delivery, but it does not claim to survive compromise of the repository publisher itself. Custom release
APIs require an explicit untrusted-source opt-in.
