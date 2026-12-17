# Security

Threadnote stores local canonical content under `~/.threadnote` with private directories and files. Every `threadnote://`
identifier is parsed into validated portable segments; traversal, ambiguous encodings, escaping links, and unsupported
file types are rejected.

Writes use per-resource locks, compare-and-swap where replacement semantics require it, a same-directory temporary
file, durable close, and atomic rename. Derived index generations are activated by a checksummed pointer only after
the full generation exists.

Model artifacts are pinned by immutable repository revision, byte count, SHA-256, role, runtime version, and license.
Install and repair extract and verify the core embedding model embedded in the standalone executable; additional model
roles require an explicit selection and download. Partial downloads are never loaded. The llama adapter requests
prebuilt binaries and refuses runtime compilation or implicit binary download.

Share publishing scrubs known credential and machine-local path patterns before writing or pushing. Handoffs and
preferences are not publishable. Publish order preserves the personal source until the shared canonical write,
verification, git commit, and push succeed.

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

The test-run capture hook (`threadnote test-run-hook`) stores only the runner, repo-relative targets, the whole-suite
flag, the exit status and the observation time of a recognized test command. It never stores the command line,
environment values or output. Records live under `~/.threadnote/test-runs` in `0700` directories and `0600` files,
partitioned by HMAC digests of the worktree root and the host session id (keyed by a random per-home secret), and expire
after seven days. The hook prints nothing and fails open. Claude Code, Cursor desktop and Cloud agents, and the Grok
Build Terminal UI run it. Threadnote writes managed entries to the user `~/.cursor/hooks.json`, which desktop agents and
the Terminal UI read. A committed `.cursor/hooks.json` makes every cloud agent in that repository, and [Cursor desktop
in a trusted workspace](./prefinish-check.md#codex-and-cursor-stop-hooks), run the managed hooks, such as
`threadnote test-run-hook` after each shell call and `threadnote prefinish-hook` at each prompt and at the end of a
turn; both fail open when `threadnote` is missing. Cursor-family captures write their own session boundary. For those
hosts, a `matched` record means that the host sent a session id, not that Threadnote observed a session start. See
[Test-run capture](./test-run-capture.md).

For the stop hooks of Claude Code, Codex, Cursor desktop, Cursor Cloud and the interactive Cursor CLI
(`threadnote prefinish-hook`), the session partition also holds the HEAD commit and the time of the session start (for
Codex and Cursor, of the first prompt), HMAC digests, keyed by the same secret, of the paths that were dirty at that
time and of the last checked state, a marker for a first timeout, and a marker that the session stays silent, after a
message, a failed baseline or a second timeout. It holds no path and no file content in clear text, and it expires seven
days after the last activity of the session. The hook fails open. The prompt hooks of Codex and Cursor do not store the
prompt for this check.

The hook can give the agent one message per session with repository paths, symbol names and the shared literals. The
agent gets it as additional context in Claude Code, as a continuation prompt in Codex, and as a user prompt in Cursor.
So repository text can reach the agent as a prompt that you did not write. The message first calls this text untrusted,
and it holds no source lines. Each part is bounded. A path is quoted, and a path that is not plain is left out: white
space, quotes, backticks, backslashes, control characters and the characters `< > | ; & % !` are some of the marks that
a plain path cannot have. It also cannot have `$(`. A finding whose name or literal has an invisible character is left
out. A plain path, a name or a literal can still contain words. See [Claude Code Stop
hook](./prefinish-check.md#claude-code-stop-hook) and [Codex and Cursor stop
hooks](./prefinish-check.md#codex-and-cursor-stop-hooks).

The managed hooks of these hosts run Git automatically, at the session start or at a prompt, and after turns, in the
directory of the session and under the configuration of that repository. The baseline and the stop check turn off the
file system monitor command, the Git hooks of the repository, external diff and text conversion commands, and the check
inside submodules. They allow Git no transport protocol, so a partial clone fetches no missing object and the hook stays
silent instead. Two effects remain. The diff can refresh the Git index, and then it takes the index lock for a moment.
Content filters stay active, because Git LFS needs them: when Git compares a changed file, it can run a `clean` or
`process` filter that the Git configuration defines. A cloned repository cannot define such a command by itself, but an
unpacked archive with its own `.git` directory can. Do not start a session in a repository whose Git configuration you
do not trust.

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
