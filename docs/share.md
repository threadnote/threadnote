# Team sharing

Threadnote shares reviewed durable memories and agent artifacts through a user-provided Git repository. Local stdio MCP,
personal native-file memory, and `share publish` / `share sync` work without a server or an identity provider. A laptop
with only Git and the Threadnote binary is a complete personal product. A [team memory server](team-memory-server.md) is
optional. Canonical shared resources remain under `~/.threadnote/data/.../memories/shared/<team>/`; git metadata and
checked-out files are isolated under `~/.threadnote/share/teams/` and `~/.threadnote/share/worktrees/`. Their exact
paths are recorded in `~/.threadnote/share/teams.json`. A copied, restored or moved home uses the clones inside itself:
Threadnote does not use, change or delete the clones of the old home. A copy must hold real folders under `share/`, not
symbolic links into the old home.

```sh
threadnote share init git@github.com:org/team-memories.git
threadnote share status
threadnote share sync
threadnote share publish threadnote://user/alice/memories/durable/projects/app/cache.md
```

The address is an example: use the one that `threadnote remember` prints. In the other commands, replace the words in
capital letters, such as `TEAM`, with your own values. Each other member runs the same `threadnote share init` command
one time; after that, `share sync` brings new memories. To link to a shared memory, use the `threadnote://memory/tn_...`
address that `share publish` prints: it works for each member.

Only active durable memories are publishable. Handoffs and preferences stay local.

Before a publish, the scrubber looks for forms that it knows, and refuses the text when it finds one:

- private keys, authorization headers (bearer, basic, digest, token and others), JWTs, and passwords in web addresses;
- tokens with the form of a known service, such as AWS, GitHub, GitLab, Google, Stripe, Slack, Discord, npm, PyPI,
  Hugging Face, DigitalOcean and Linear;
- `password: <value>` or `password=<value>`, also for names that end with `passphrase`, `passcode`, `pwd`, `_pass`,
  `secret`, `api_key`, `access_key`, `private_key` or `token`. The name can have a number (`password1`), a remark
  (`Password (staging):`) or Markdown marks (`**Password:** <value>`). The value can also be alone on the next line, in
  the next cell of a table, or in a table column with a password or a key as its header. The value needs a letter, a
  digit, and 8 characters (20 after `token`);
- the password in `mysql -p<value>`, `curl -u user:<value>` and `--password <value>`;
- paths in a home folder, a temporary folder or on a Windows drive. `--redact` replaces these paths and nothing else.

A value that looks like a placeholder or like code is not a secret: `<value>`, `${VAR}`, `$VAR`, `{{ x }}`, `****`,
`process.env.X`, `getPassword1()`. So a password with such a form is not found, for example one that starts with `$`.

It does not find other secrets, such as a password in a sentence (`The password is <value>`), an `Authorization:` value
without a scheme, one without a digit, or one under another name (`DB_PASSWORD_PROD`, `redisPass`, or a table column
`Secret` or `Token`), or one in a table column with more words in the cell. It also does not find these passwords:

- in CSV text with a `password` column;
- in a netrc line (`machine <host> login <name> password <value>`);
- after the word for "password" in another language (`Passwort: <value>`);
- after the wide colon of Chinese and Japanese keyboards (`password：<value>`).

It does not find names, email addresses or customer data. `share sync` pushes files that you changed by hand in the
worktree without this check. Read the text before you share it.

**Who publishes feature memory.** The author of the change owns team feature-memory publication (`dev-cycle`). Independent
reviewers of someone else's PR may recall shared knowledge for alignment checks; they must not publish or ask which team
to publish to on the author's behalf. That prompt belongs with the author when they land the work or address review
feedback.

A memory with [code citations](memory-code-citations.md) is publishable only when every citation was captured from
clean committed source, has a portable remote repository identity, and contains valid canonical metadata. A dirty,
local-only, or malformed citation blocks preview and publication. Commit the cited source and recapture it; Threadnote
never strips code evidence to make a memory shareable.

Publish is transactional:

1. re-read and scrub the personal source;
2. create and verify the shared canonical resource;
3. stage, commit, and optionally push the shared file;
4. verify the personal source did not change;
5. remove the personal copy.

A failed canonical write, verification, commit, or push preserves the personal source. Artifact and pack publishing
uses an undo journal so partial companion trees are removed and replaced content is restored.

Successful memory publication records a private, identity-fenced relocation before removing the personal copy, so an
old `threadnote://` pointer continues to read the shared canonical memory. Memories published by older Threadnote
versions may predate those receipts. On such a miss, `read_context` returns the requested URI plus a machine-usable
`recall-canonical-uri` recovery: recall globally by the stable topic, then read the canonical URI it returns. The
recovery intentionally omits a project filter because older pointers contain a path slug, while the canonical memory
may retain a human-readable project name. Threadnote does not guess a destination across namespaces when it cannot
prove the memory identity.

## Read-only shared teams

Use a persistent read-only team when Threadnote should fetch, ingest, recall, report status, and install artifacts but
must never publish or push into that repository:

```sh
threadnote share init git@github.com:org/team-memories.git --team reference --read-only
threadnote share set-access --team reference --mode read-only
threadnote share sync --team reference
```

`share list` and `share status` display the persisted access mode. Read-only sync fetches, rebases, and ingests remote
changes, disables housekeeping commits and pushes, and refuses dirty worktrees or local commits instead of
auto-committing them. Memory publication, replacement of a shared memory, moves from or to the team, unpublish,
local/merged conflict publication, and artifact or pack publication fail before mutation, and keyword enrichment skips
the team. `--take shared`, recall, status, artifact installation, rename, and removal remain
available. Switch back explicitly with `share set-access --team TEAM --mode read-write`.

## Unpublish a shared memory

`share unpublish --dry-run` performs the same destination and Git/worktree preflight as apply. It reports `--mode
create` when the personal destination is absent and `--mode resume` when the expected personal copy is already present
byte-for-byte. A different personal memory is a conflict in both modes and is never overwritten. Apply rechecks the
shared source and personal destination before deleting the shared canonical resource, so an interrupted unpublish can
be retried without losing either version.

Apply asks the remote first. When the team changed the memory after your last sync, it changes nothing: run `share sync`,
then unpublish again, so that your personal copy has the newest text. `--dry-run` and `--no-push` do not ask the remote,
and know only what the last sync or check fetched. When the remote does not answer, apply gives a warning and continues.
Its push then fails, and the next `share sync` sends the deletion.

`threadnote archive` and the `archive_context` tool refuse a shared memory. An archive would remove only the copy on
your computer, and the next sync would bring it back. To archive a shared memory:

1. Make sure that the team agrees: unpublish removes the memory for all members.
2. Run `threadnote share sync --team <team>`.
3. Run `threadnote share unpublish <shared-uri> --team <team>`.
4. Run `threadnote archive <personal-uri>` with the personal address that unpublish prints.

If your computer has read-only access to the team, ask a person with write access. You can archive a memory that stays
in the folder of a removed team, because no sync brings it back.

## Rename or retire a team

For `share rename`, moving the worktree and gitdir and updating `teams.json` is the commit point. A later reindex or old
namespace cleanup problem is reported as a warning after the rename succeeds. Follow the warning using the new team
name: run `threadnote share sync --team NEW_TEAM` before removing a retained old namespace with `threadnote forget
OLD_SHARED_ADDRESS --recursive`. Do not retry the original rename after `share list` shows the new name.

`share remove` refuses to delete a clone with commits that are not pushed. Run `threadnote share sync` first, or keep the
clone with `--keep-files`. A commit of only the `.gitignore` file does not count, because Threadnote makes it.

When Git cannot show that all notes are pushed, for example in a home that was copied without its Git folders or with a
file that is changed but not committed, `share remove` first copies the notes that it deletes to
`share/conflict-backups` and prints the folder. It skips a text that the team purged. Without the clone it cannot know
which texts were purged. If you set up the team again, the next `share sync` deletes their copies. If not, delete the
copy yourself.

`share remove` disconnects the team and recursively removes its canonical shared namespace. `--keep-files` retains
only the checkout worktree and gitdir; it does not retain the canonical namespace. `--preserve-local` first plans every
durable memory as a personal `create` or byte-identical `resume`, converts shared visibility to personal, and refuses
the entire removal before changing team configuration if any different personal destination exists. Cleanup failures
after the configuration commit are bounded warnings with an explicit recovery action.

`share sync` is remote-authoritative for clean tracked files and records pending canonical-store replays when one item
fails. Dirty state, divergent local content, or conflicting edits are surfaced for explicit resolution:

```sh
threadnote share conflicts
threadnote share conflict show CONFLICT_ID
threadnote share conflict resolve CONFLICT_ID --take shared
```

Use `--take local` only after reviewing the scrubbed content, or provide an explicit merged file. Backups are written
before conflict mutation.

A colleague can delete a memory and publish it again, or two people can create the same topic. Then the shared file has
another `memory_id` than your copy. A sync takes the shared file when your copy is a version that Git had. When your copy
has other text, the sync reports a conflict. `--take shared` then replaces your copy, and a backup in
`share/conflict-backups` keeps your text.

When an automatic sync does not finish, recall and read show the newest warning of each team once in an agent session,
and the CLI shows it at most once an hour. `threadnote doctor` shows it each time. The warning goes away after a good
sync. It also tells you when commits of your clone wait for a push, because an automatic sync does not send them.

You can edit a shared file by hand in the worktree of the team. Run `share sync` directly after the edit: it commits and
pushes your text. The automatic sync before a read does not. When it has something to bring in, it takes the edited file
back from Git, because the remote is authoritative. It first copies your edit to `share/conflict-backups`. Recall and
read then name the folder in the same way as a sync that did not finish, and `threadnote doctor` names it until the next
`share sync`, which prints it one more time. It does not copy a text that the team purged.

When two people change different parts of one memory, `share sync` merges both edits and keeps the later time in the
header. When they change the same text, the sync stops with an open Git rebase. The message names the files and the
steps: edit the files, add them, continue the rebase, and sync again. A sync or a publish refuses a memory that still
has the conflict markers of the merge. When one of you deleted the memory and the other changed it, the message says who
did what, and gives the command that keeps it deleted.

While a Git operation is open in the worktree of the team, publish, a replace of a shared memory, `share unpublish` and
`share conflict resolve` write nothing and print the steps to finish it or to go back. For a merge that you started,
they print only the steps to go back. `share conflict resolve` also writes nothing when the clone and the remote both
have new commits. Run `threadnote share sync --team TEAM` first.

When its push fails, for example because the remote has newer commits, `share publish` syncs the team once and tries
again. If that sync stops, your personal copy stays. After a good sync, publish the memory again. When the team
purged or deleted the memory, or purged its text, the publish stops and does not send it again. A replace of a shared
memory and `share unpublish` follow the remote in the same way.

## Change the remote address

Use `share set-url` when the repository of a team moves:

```sh
threadnote share set-url NEW_ADDRESS --team TEAM
```

The command accepts only a remote whose share branch contains the history of the share. In another case it changes
nothing, and it prints the next steps.

To move to an empty repository, stop shared writes and copy the share branch from the old address. A laptop that pushes to
the old address after the copy cannot use the new one until you copy the branch again.

```sh
git clone --bare --single-branch --no-tags --branch BRANCH OLD_ADDRESS share.git
git -C share.git push NEW_ADDRESS refs/heads/BRANCH
threadnote share set-url NEW_ADDRESS --team TEAM
```

Copy only the share branch from the old address, not from an old clone: an old clone can hold a memory that was purged.
If the old address does not answer, the command prints a push from your own clone. That copy can hold text that was purged
after your last sync.

To use another repository as it is, remove the team and initialize it again. First copy the files that only your clone
has.

```sh
threadnote share remove --team TEAM
threadnote share init NEW_ADDRESS --team TEAM
```

If you change the address with Git directly, the automatic sync stops and asks for a manual sync. A manual sync and each
shared write do the same check as `share set-url`. To go back, run `share set-url` with the old address. If the new
address already has new commits, the command refuses the old one until you copy the share branch back with the same
commands.

A team memory server does not follow the move. Its operator must
[move the share on the server](team-memory-server.md#move-a-share-to-another-repository) too.

A shared write or a sync does not push to a remote that went back, for example after a forced reset or after somebody
created the repository again. Your change stays in the local commits. Run `threadnote share sync`. If the share branch is
gone from the remote, the sync stops and prints the command that restores it.

## After a forced push without a purge

A forced push can remove memories of the team from the share branch. When there is no purge record that explains it, the
sync stops, names the files, and removes nothing. It prints a command that puts the files back on the remote, when the
old history allows that. If the files must go, run:

```sh
threadnote share sync --team TEAM --accept-rewrite
```

This removes the memories and the old commits from your clone. It first keeps a copy of each memory in
`share/conflict-backups` and prints its folder. If a text must go, delete that copy too. A purge with a record needs no option.

If the message says that the purge record is damaged or gone, the rewrite can be a purge. Do not push the old commits
back. Ask the share administrator, and accept the rewrite when the memories were purged. In this case Threadnote keeps no
copy.

## After a purge on the team memory server

An operator can [purge a memory](team-memory-server.md#purge-a-memory) from a share. The purge rewrites the Git history
of the share. Upgrade each laptop to the first release after v6.0.0-beta.4 before a purge: an older release can push the
old history back.

The automatic sync follows the new history by itself only when the share has a new purge record and you have no local
work. In other cases it stops with a warning. Then run:

```sh
threadnote share sync --team TEAM
```

This sync does the following:

- It names the memories that it removes from your laptop.
- It keeps your local changes to other memories, puts them in one commit, and pushes them. It drops your changes to a
  purged memory, and each local copy of a purged text, also under another name or with another header. It names them.
- It removes the old commits of the share branch, the purged text in the search indexes, and the conflict backups with a
  purged version.
- It stops on a conflict, as each sync does. Finish the rebase, and then sync again.

A read-only team with local commits stops. Copy your changes to a writable clone. Do not push the commits of this clone,
because they can hold the purged memory.

Your personal memories and handoffs stay. If one has the purged text, delete the text, and do not publish it again.

The sync cannot remove every copy. It reports what it finds. Clean up these copies yourself:

- **A copy with a changed text.** The purge record has hashes of the full text, so the sync cannot know a copy in which a
  word is different, a part of the text in another memory, or a copy with a damaged header. The sync pushes it. Change
  or delete it.
- **A copy with another status, relation or code link, when an older server made the purge record.** Such a record has no
  hash of the text alone, so the sync pushes this copy too. Upgrade the server before you purge, and
  do not go back to an older one: it removes that hash when it writes the record again.
- **Other conflict backups.** A backup with another text of the purged memory, or one that the sync could not check,
  stays. Read it, and delete it if it holds the purged text. Without the purge record file, the sync cannot know which
  backups hold purged text. Then read every backup of the share in `share/conflict-backups`.
- **A different memory at the same path.** When you accept a rewrite without the purge record file, the old text can stay
  in the store if a different memory now uses its path. The sync reports a conflict. Resolve it to remove the old text.
- **Branches, tags, and stashes.** Delete each one that still holds the old history.
- **Linked worktrees.** Find them with `git worktree list`, and remove them. Look for old positions with
  `git reflog show --all`.
- **Recorded conflict resolutions.** Delete the `rr-cache` directory in the Git directory of the clone.

The file `.threadnote-purge-tombstones.json` in the share holds the purge records. Never delete it, and never replace it
with an older version. When it is damaged or deleted, Threadnote uses the older records in the Git history to stop a push
of a purged text. If a sync reports that the file is damaged, ask the share administrator to restore the current
version from the server.

## Known limits of shared teams

- Team sharing is not fully tested on Windows.
- If the old remote is gone, `share set-url` cannot see a purge that your clone did not sync before.
- `share set-url` accepts a fork that contains the history of the share. If a purge removed a memory after the fork, the
  fork can bring it back.
- Threadnote reads only the fetch address of `origin`. It does not see `pushurl`, `url.<base>.insteadOf`, or a push that
  you make with Git.
- After a change of the address with Git, `teams.json` keeps the old address. Run `share set-url` to record the new one.
- The local store refuses a shared file that replaces a directory with the same name.
- A renamed share branch is not followed. Remove the team and initialize it again.
- After `share init --no-push` on an empty remote, `share sync` stops until the first shared write pushes the branch.
- A manual `git fetch --prune` removes the last known position of the remote when the repository was created again. Then
  Threadnote cannot see that the remote went back.
- A sync stops and changes nothing when Git returns more than 32 MiB of paths or commits, or one file over 256 MiB.

## Shared agent artifacts

Skills, commands, and constellation packs are namespaced by agent and kind. Bundle manifests list every member and
path rewrite. The memory-share scrubber does not run on these artifacts; `--redact` is ignored. Unsafe traversal,
binary content without explicit permission, embedded binary credentials, machine-local paths in binaries, reserved
tokens, and locally modified installs are blocked. Declared pack `pathRewrites` still tokenize repo-root paths for
portable install.

Each agent installs into its own folder:

| Agent                 | Skills                                       |
| --------------------- | -------------------------------------------- |
| Codex                 | `~/.codex/skills/threadnote/<team>/<skill>`  |
| Cursor and Grok Build | `~/.cursor/skills/threadnote/<team>/<skill>` |
| Claude Code           | `~/.claude/skills/threadnote/<team>/<skill>` |

Use `--agent cursor` for Grok Build. Packs install into `skills/threadnote-packs/<team>/<pack>` in the same agent
folder.

Claude Code reads only the direct folders in `~/.claude/skills`. Therefore, Threadnote writes a plugin manifest at
`~/.claude/skills/threadnote/.claude-plugin/plugin.json`, and one for `threadnote-packs`. The manifest lists each
installed skill folder. This needs Claude Code 2.1.157 or later. Start a new session after an install. Claude Code
then shows:

- A skill as `/threadnote:<skill>`.
- A skill from a pack as `/threadnote-packs:<skill>`.
- A command from `~/.claude/commands/threadnote/<team>/<name>.md` as `/threadnote:<team>:<name>`.

The skill name comes from `name` in `SKILL.md`. Without a `name`, it comes from the folder.

An update, `threadnote repair` or `threadnote install` also refreshes the manifest. An installation from an older
Threadnote release thus needs no command. Your organization can limit plugins with
`strictKnownMarketplaces`. In that case, it must allow the source `skills-dir`. If two installed skills in one
namespace have the same name, Claude Code shows only one of them. Threadnote does not change a `plugin.json` that it
did not write.

To remove a skill, delete its folder. To remove all skills, delete the full `threadnote` or `threadnote-packs` folder.
Claude Code can report the missing path of a deleted skill folder one time, in `/plugin`. The Threadnote hook at
session start, the next install or the next repair then corrects the manifest. An install that selects the deleted skill
installs it again while the team shares it. An install without `--name` selects it.

`threadnote uninstall` removes the manifests and keeps the skill files. `threadnote share remove` also keeps the
installed skills. To remove them, delete their folder.

### Scripts in skills and packs

A script keeps its right to run. `share publish-artifact` and `share publish-bundle` record the execute bit of your file
in Git, and `share install-artifacts` sets it on the installed file. The publish preview shows `executable` next to such
a file. Read a script before you run it.

- If only the execute bit changed, publish again without `--force`.
- If an older Threadnote release published the script, its author must publish it again. Then run
  `threadnote share install-artifacts --apply`.
- If you set the bit on an installed file yourself, Threadnote keeps it.
- Windows has no execute bit. A publish from Windows keeps the bit that Git already has. A script that is new in Git
  gets no bit.

### Line endings on Windows

Git for Windows changes LF to CRLF in the files that it writes (`core.autocrlf=true`). Shared notes must stay the same
on each computer, so Threadnote sets `core.autocrlf=input` in the clone of the team. It never changes your global Git
configuration, and it does nothing when that setting is not `true`.

- `share init` sets it for a new clone. The next `share sync` or automatic sync sets it for an older clone, and gives its
  files and the local store LF. This makes no commit.
- `share sync` commits your edits first, and the team gets only the lines that you changed.
- If a file is in use, the next sync tries again.
- Limit: a file with `eol=crlf` in the `.gitattributes` of the team keeps CRLF. Do not use `eol=crlf` for notes.

### Updates of installed artifacts

`threadnote share install-artifacts` and the MCP tool `install_shared_skill` always ask the remote of the selected team
for updates first. The preview does this too. Use `--no-sync` in the CLI to use only the local version. If the remote does
not answer, or the sync stops, you get a warning and Threadnote uses the local version.

## Organization credentials

Machine-to-machine graph and registry credentials, including Okta custom authorization servers, are described in
[OAuth machine credentials](oauth-machine-credentials.md) and [OAuth user credentials](oauth-user-credentials.md).
