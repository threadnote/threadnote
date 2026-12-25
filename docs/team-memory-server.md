# Team memory server operator guide

This guide is for the operator of the Threadnote team memory server as a single server, and for the scaled deployment
with reader replicas and one writer (see
[Scaled deployment: readers and one writer](#scaled-deployment-readers-and-one-writer)). The server gives remote
agents, such as Cursor Cloud agents, the memory tools `recall_context`, `read_context`, `list_context`,
`remember_context`, and `memory_write_status` through one server entry of your MCP gateway or remote MCP client. The
agents need no Threadnote installation, no share clone, and no repository credential.

The platform manifests (Deployment, Service, volume, secrets, and scrape config) live in the company deployment
repository. This guide gives the values that they must have.

## Current limits

- Run one pod. It runs every role (`--role all`): the HTTP tools, the writer, the change feed, and the snapshots.
- Each request with a bearer token of the config resolves to the shared `gateway` principal, and can read every
  configured share. [Bearer tokens](#bearer-tokens) and the [write policy](#share-write-policy) control only writes. For
  rights of one person, use a [personal token](#personal-identity).
- Server commits use the GitHub App bot as author. Laptop publishes keep the real author of the person.
- Memory metadata records the client name from `X-Forwarded-User-Agent` in `source_agent_client` with the prefix
  `unverified:`. The gateway does not prove the name. Only a [personal token](#personal-identity) proves a person.
- The server does not read the checkout of a remote agent: `callerCwd` gives a handoff no project and no workspace
  scope, and a write with `codeRefs` is refused, because the server cannot check the file. An edit of a memory
  keeps the file links that a laptop saved. A recall with `codeRefs`
  needs the [address of the repository](#memories-of-a-file). Agents must pass `project` explicitly on each handoff
  write; the `threadnote-team-memory` skill of the Cursor plugin tells them to.

## Image

Build the image from `deploy/team-memory/Dockerfile` at the repository root. The image is not part of the laptop
release payload.

```sh
docker build -f deploy/team-memory/Dockerfile \
  --build-arg THREADNOTE_VERSION=<version> \
  --build-arg THREADNOTE_RELEASE_SHA256=<sha256> \
  --build-arg THREADNOTE_GIT_APP_SLUG=<app slug> \
  --build-arg THREADNOTE_GIT_APP_ID=<bot user id> \
  -t <registry>/threadnote-team-memory:<version> .
```

- `THREADNOTE_VERSION` is the published release, without the `v`. It is required.
- `THREADNOTE_RELEASE_SHA256` is the checksum of `threadnote-linux-x64.tar.gz` (or `-arm64`) from the `.sha256`
  asset of the release. It is required. The build fails when the archive has a different checksum.
- `THREADNOTE_MODEL_SHA256` has the checksum of the bundled core embedding model as its default. The build fails when
  the release does not bundle that model. Change it only with a release that changes the model.
- `THREADNOTE_GIT_APP_SLUG` and `THREADNOTE_GIT_APP_ID` are the slug of the GitHub App and the user ID of its bot
  account (`GET https://api.github.com/users/<slug>%5Bbot%5D` returns it). They are required. The build writes them
  into `deploy/team-memory/gitconfig`, which the image installs as `/etc/gitconfig`, so server commits have the author
  `<slug>[bot] <<id>+<slug>[bot]@users.noreply.github.com>`.
- Build one architecture per build, because the release checksum is per archive.

The image runs `threadnote serve --http --role all` as the non-root user `10001` on port 8080. The admin routes listen
on the loopback port 8081 only.

### Embedding model

Recall uses the bundled core embedding model (`bge-small-en-v1.5-q8`). The build checks that the release bundles it
with the pinned checksum. At each start, before it serves recall, the server installs the model from the executable
into the data home, verifies its checksum, and selects it. This needs no network, and a start with an installed model
only verifies it. If the install or the selection fails, the server keeps serving: recall returns lexical
results, `/readyz` answers 200 with `"warnings": ["embedding-model-unavailable"]`, and the server log has the cause and
the next step. The server tries again in the background, first 60 seconds after the failed start and then every 60
seconds, until it succeeds. Then the model is installed and the warning goes away; semantic results follow once the
vector index for that model is built. Check the model bundled in the executable and the permissions of the data home
disk. If the data home already selects another embedding model, the server keeps that selection and installs that
model instead. Only the core
model is in the executable: a data home that selects another model downloads it at start, so that pod needs network
egress to the model source.

### Pod security context

The volume of the data home must be writable by the user `10001`. Set this pod security context, so that the kubelet
gives a new volume to the group `10001`:

```yaml
securityContext:
  runAsUser: 10001
  runAsGroup: 10001
  runAsNonRoot: true
  fsGroup: 10001
containers:
  - name: threadnote
    securityContext:
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities: {drop: [ALL]}
    volumeMounts:
      - {name: data, mountPath: /var/lib/threadnote}
      - {name: tmp, mountPath: /tmp}
```

With `readOnlyRootFilesystem`, mount an `emptyDir` at `/tmp` for Git and temporary files. The server writes only to the
data home and to `/tmp`.

## Configuration

The image reads `/etc/threadnote/team-memory/config.json`. Mount it from a ConfigMap. Relative file paths in the
config resolve from the directory of the config file.

```json
{
  "version": 1,
  "bearerTokens": [
    {"label": "agents", "tokenFile": "/var/run/secrets/threadnote/bearer/agents"},
    {"label": "portal", "tokenFile": "/var/run/secrets/threadnote/bearer/portal", "writes": false}
  ],
  "objectStore": {"bucket": "<bucket>", "prefix": "<deployment>", "region": "<region>"},
  "shares": [
    {"id": "threadnote", "remote": "https://github.com/<org>/threadnote-memory.git", "remoteWrites": true},
    {"id": "<team>", "remote": "https://github.com/<org>/<team>-memory.git"}
  ],
  "limits": {"durableWritesPerMinute": 60, "durableWriteBurst": 120}
}
```

- `bearerTokens` or `bearerTokenFile`: the tokens that your MCP gateway sends. Set exactly one of them. See
  [Bearer tokens](#bearer-tokens).
- `identity` and `people` are optional. They let a person use the server with a personal token. See
  [Personal identity](#personal-identity).
- `shares[].remoteWrites`: set it to `true` to let remote agents write durable memories to the share. The default is
  `false`. See [Share write policy](#share-write-policy).
- `shares[].remoteProposals`: set it to `true` to let remote agents propose durable memories to the share. The default is
  `false`. See [Proposals](#proposals).
- The GitHub App installation token file is named by the environment variable `THREADNOTE_GIT_TOKEN_FILE`. The image
  sets it to `/var/run/secrets/threadnote/git-token/token`, which is also the default. The credential helper reads the
  token from it, and the writer exports its age.
- `githubWebhookSecretFile`: the file with the secret of a GitHub push webhook. See
  [Refresh of a share](#refresh-of-a-share).
- `objectStore`: the S3 bucket for the change feed and the snapshots. The server does not start without it.
- `writerUrl`: only for the scaled deployment reader role, the internal URL of the writer Service, for example
  `http://threadnote-writer:8080`. Give only the origin: a user name, a password, a path, a query, or a fragment is
  refused. Plain `http` is allowed for a Service in the cluster.
- `limits` is optional. The example shows the defaults of the [write rate limit](#write-rate-limit). A change of
  `limits` applies only after a restart. Other config changes apply without a restart.
- A change of `shares[].remote` does not move a share that the server already cloned, also after a restart. The writer
  logs a warning, keeps the old repository, and refuses a purge of the share. See
  [Move a share to another repository](#move-a-share-to-another-repository).
- The server only logs a warning for an unknown key at the root or in a share. Read the server log after a change: a
  misspelled `remoteWrites` or `remoteProposals` leaves the share without remote writes or proposals.
- When a changed config is invalid, the server keeps the last valid config and logs the error.

### Refresh of a share

The server looks for new commits on the remote of each share every 10 minutes. Thus a merged pull request or a publish
from a laptop can need 10 minutes to reach the agents. Two signals make this faster. After a signal, the refresh starts
after about 1 second, but signals start at most one refresh per share in 30 seconds.

- **GitHub webhook.** Write a random secret to a file, and name the file in `githubWebhookSecretFile`. In the repository
  settings on GitHub, add a webhook for the `push` event with the URL `https://<server>/webhooks/github`, the content
  type `application/json`, and the same secret. GitHub must be able to reach this URL. Without the key, the server does
  not have this route.
- **Laptop publish.** Set the environment variable
  `THREADNOTE_SHARE_PUBLISH_NOTIFY_URL=https://<server>/notifications/share-published` on the laptops. A publish and
  `share sync` then send the team name to the server. The team name on the laptop must be the `id` of the share.

In a scaled deployment, send both signals to the writer: the readers do not have these routes.

In the writer pod, `threadnote serve admin retry-share <share>` refreshes a share at once.

### Share write policy

A share accepts durable writes from remote agents only with `"remoteWrites": true`, and proposals only with
`"remoteProposals": true`. The agent uses the same tool for both. The server decides for each share:

| Right of the caller | `remoteWrites` | `remoteProposals` | Result of a durable write          |
| ------------------- | -------------- | ----------------- | ---------------------------------- |
| `write`             | `true`         | any               | The server writes the memory       |
| `write`             | `false`        | `true`            | The server makes a proposal        |
| `write`             | `false`        | `false`           | The write fails, `share-read-only` |
| `propose`           | any            | `true`            | The server makes a proposal        |
| `propose`           | any            | `false`           | The write fails, `token-read-only` |
| `read`              | any            | any               | The write fails, `token-read-only` |

- After a failed write, the server has written nothing, and it does not select another share.
- Reads and handoffs work for each share. Laptops write through Git, so the policy does not apply to them.
- At the start and after a change, the writer logs the shares without remote writes.

### Proposals

A proposal is a memory that a person must approve. The server makes one commit with one memory file on a new branch of
the share repository. The branch name starts with `threadnote/proposal/`. The receipt has the state `proposed` and the
name of the branch. The memory is not stored: `recall_context` does not find it until a person merges the branch.

Before you set `"remoteProposals": true`:

1. Protect the share branch on the Git host. The server cannot decide who may merge: only the rules of the Git host can.
   For example, require a review for each pull request. The App still needs its bypass for direct writes and for a
   [purge](#purge-a-memory).
2. Make sure that nobody uses a branch under `threadnote/proposal/` for other work. The server owns all these branches,
   and it can replace or delete each of them.
3. Let the App create and delete these branches. The permission `contents: write` is sufficient. The server does not
   open a pull request.
4. Read the [warning about pull requests and purges](#pull-requests-keep-old-text).

To accept a proposal, a person opens a pull request from the branch and merges it. On GitHub, open
`https://github.com/<org>/<repository>/compare/<share branch>...<proposal branch>`, or run
`gh pr create --repo <org>/<repository> --head <proposal branch>`. As an alternative, merge the branch in a clone and
push the share branch. A person can also add commits to the branch first.

- After the merge, the server [refreshes the share](#refresh-of-a-share) and serves the memory. Then it deletes the
  branch: also after a squash merge, when the share has the same file as the branch. A branch that got a newer push
  stays.
- After a squash merge, a person can change the memory again before the refresh. Then the server cannot know that the
  branch is merged. Delete the branch yourself.
- To refuse a proposal, close the pull request and delete the branch. The server does not delete a refused proposal.
- The same proposal always has the same branch. If the branch exists already, the server makes no second one. A changed
  text, project, topic, keyword, reference, or outcome is another proposal with its own branch. After you delete the branch of a refused
  proposal, an agent can propose the same content again.
- A share can have 100 open proposals. Then a new one fails with `too-many-proposals` until a person merges or deletes
  some. One caller with the propose right can fill this limit alone, and its refused proposals also use the
  [write rate limit](#write-rate-limit) of the share. Give the right only to callers that you trust. Each open branch makes the next refreshes longer: 100 branches added 2.3 seconds to a refresh on a busy laptop.
- A proposal for an existing memory names the version that it replaces. The server refuses it with `memory-conflict` when
  this version is not current. If the memory changes later, the person gets a normal Git conflict in the merge.
- If the share has the proposed content already, the answer is `unchanged`, and there is no branch.
- The checks of a direct write also apply to a proposal: secrets, purged text, the path, and the
  [write rate limit](#write-rate-limit).
- The commit author is the bot. The memory in the branch has the label of the person or the client name, as a direct
  write has.

These answers mean that there is no confirmed proposal:

| Code                  | Cause                                                                                    | Next step                                                                                                |
| --------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `proposal-not-pushed` | The server could not reach the Git host, or lost its answer                              | The agent sends the same proposal again after `retryAfterMs`                                             |
| `proposal-rejected`   | A rule of the Git host refused the branch, or the server has no access to the repository | Let the App create branches with the name `threadnote/proposal/`, and check its access to the repository |
| `too-many-proposals`  | The share has 100 open proposals                                                         | Merge proposals, or delete their branches                                                                |

### Bearer tokens

`bearerTokens` is a list with one entry for each caller group:

| Key         | Value                                                                                                                              |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `label`     | A unique name: 1 to 32 lowercase letters, digits, and hyphens. The request log has it as `token`                                   |
| `tokenFile` | The file with the token. Each entry needs its own file                                                                             |
| `writes`    | `false` makes the token read-only. `"propose"` lets it only read and propose. Without the key, or with `true`, the token can write |

- An unknown key in an entry is an error. Thus a misspelled `writes` cannot give write access.
- A read-only token can read every share and every handoff. Each durable or handoff write fails with `token-read-only`.
  Give such a token to a portal that many people use, because the server cannot know which person sends a request.
- A token with `"writes": "propose"` can read every share and every handoff, and it can [propose](#proposals). It cannot
  write a handoff, because nobody reviews a handoff.
- `bearerTokenFile` is the short form for one token. This token can write, and its label is `gateway`.
- The server reads the token files again without a restart. While a token file is missing or empty, `/readyz` answers
  503 with `token-unavailable`, and requests with that token get 401. With a readiness probe on `/readyz`, the pod then
  gets no traffic at all. Mount the token file before you add its entry.
- When two files hold the same token, the server uses the entry with the smallest right and logs a warning.

### Personal identity

A bearer token of the config stands for a group of callers. With `identity` and `people`, the server also accepts a
personal token of your identity provider. Then it knows the person, and each person has their own rights. Without
`identity`, the server accepts only the tokens of the config.

```json
{
  "identity": {
    "issuer": "https://<issuer>",
    "jwksUrl": "https://<issuer>/<path of the public keys>",
    "audience": "threadnote-team-memory",
    "publicUrl": "https://<public host>/mcp",
    "maxTokenLifetimeSeconds": 3600
  },
  "people": [
    {
      "label": "alice",
      "subject": "<sub of the token>",
      "shares": {"threadnote": "write", "<team>": "read"},
      "handoffs": "write"
    }
  ]
}
```

| Key in `identity`         | Value                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `issuer`                  | The exact `iss` of the tokens. An `https` URL                                                                |
| `jwksUrl`                 | The address of the public keys of the issuer. An `https` URL                                                 |
| `audience`                | The exact and only `aud` of the tokens                                                                       |
| `publicUrl`               | The public `https` address of the MCP endpoint. The server never reads it from a request                     |
| `maxTokenLifetimeSeconds` | The longest accepted time from `iat` to `exp`, from 60 to 86400. The default is 3600. It also limits the age |

| Key in `people` | Value                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------ |
| `label`         | A unique name in the format of a bearer token label. No bearer token and no other person can have it   |
| `subject`       | The exact `sub` of the token. The server never writes it to a memory, a log, or a metric               |
| `shares`        | The right for each share: `read`, `propose`, or `write`. The person cannot see a share without a right |
| `handoffs`      | The right for all handoffs: `none`, `read`, or `write`. The default is `none`                          |

- A right includes the smaller rights. `propose` lets the person read the share and [propose](#proposals) memories.
- The server accepts only RS256 tokens. Each token needs `sub`, `iat`, and `exp`.
- A person without an entry in `people` gets 403. To remove a person, remove the entry: no restart is necessary.
- A share that the person cannot read gives the same answers as an unknown share. This also applies to notices, errors,
  and `memory_write_status`.
- The right and the [policy of the share](#share-write-policy) decide if a durable write is stored, is proposed, or fails.
  The message of a failure names the share when the server knows it.
- A handoff write needs the handoff right `write`. Without it, the write fails with `token-read-only`.
- Handoffs are in one pool for all shares. The handoff right applies to the full pool, so give it only to people who can
  see the handoffs of every share.
- `list_context` needs at least one readable share. A person with the handoff right and no readable share gets an empty
  result from `recall_context`, plus the handoff of `project` and `handoffScope`. A person without both rights gets an
  error.
- A person can use an MCP session only if the same person opened it.
- `/metrics` and `/healthz/shares` refuse a personal token with 403.
- A memory of a person has `person:<label>;unverified:<client name>` in `source_agent_client`. The commit author stays
  the bot.
- An unknown key in `identity` or in an entry of `people` is an error. For `people`, the error message names the allowed
  keys and not the wrong key, because a wrong key can be a subject or an email.

A wrong or expired token gets 401. The `WWW-Authenticate` header names the metadata address,
`/.well-known/oauth-protected-resource` with the path of `publicUrl`. The metadata needs no token and names the issuer,
so an MCP client can start the sign-in. Route this path to the server also.

When the server cannot read the public keys, personal tokens get 401. The server tries to read the keys at most one time
in 10 seconds. The bearer tokens of the config, `/healthz`, and `/readyz` continue to work.

In the scaled deployment, use the same `identity` and `people` for the readers and the writer. A reader forwards the
token, and the writer verifies it again. A gateway that replaces the `Authorization` header hides the person: send
personal tokens through a route that keeps the header.

For local tests only, `THREADNOTE_TEAM_MEMORY_ALLOW_HTTP_IDENTITY=1` accepts `http` addresses in `identity`. The server
logs a warning. Never set it in a real deployment.

### Write rate limit

Each share has its own limit for remote durable writes and proposals together. Reads and handoffs have no such limit.

- `limits.durableWritesPerMinute` (default 60) is the steady rate.
- `limits.durableWriteBurst` (default 120) is the number of writes that a share accepts at once after a quiet time.
- A refused direct write, and one with content that the share has already, does not count.
- Each proposal that reads the Git host counts, also a repeated, an unchanged, or a refused one.

Above the limit, a write fails with `busy` and `retryAfterMs`. The server writes nothing. The agent waits that time and
sends the same write again. The metric `threadnote_write_rate_limited_total` counts these answers for each share.

### Object store credentials

The server uses the Bun S3 client. It reads credentials only from the environment: `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, and `AWS_REGION` (the `S3_` names also work). It does not read AWS profile
files, instance metadata, or web identity tokens. Thus IRSA and EKS Pod Identity do not work. Put an access
key of a user that can only read and write the bucket prefix in a Kubernetes secret, give it to the pod as environment
variables, and rotate it on your normal schedule. The key must also be able to list and delete objects of the prefix:
a [purge](#purge-a-memory) deletes the objects that hold the old text.

### Local object store

A local directory object store (`"objectStore": {"directory": "<path>"}`) does not survive the loss of the machine.
The writer refuses it unless `THREADNOTE_TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE=1` is set. Use it only for local runs and
tests, never in the pilot.

## Git credentials and token rotation

1. Create one GitHub App with `contents: write` and install it only on the share repositories. If a ruleset or branch
   protection applies to the share branch, let the App bypass it, also for forced pushes. A
   [purge](#purge-a-memory) must rewrite the branch. If the repository has files in `.github/workflows`, also give the
   App `workflows: write`.
2. Let External Secrets make a new installation token every 30 minutes. An installation token expires after one
   hour.
3. Mount the secret as a volume, not as an environment variable and not with `subPath`. The kubelet then replaces the
   file when the secret changes.
4. The credential helper reads the file on each fetch and push. A new token takes effect on the next Git call without a
   restart.

The image config gives the helper to Git only for `https://github.com`, and the helper answers only a request with
`protocol=https` and `host=github.com`. Thus the token never goes to another host, a redirect target, or a proxy. The
server refuses a share `remote` that starts with `http://`.

The server sets the Git transport settings in each share clone: a low-speed limit for HTTPS, and a `core.sshCommand`
with `BatchMode`, a connect timeout, and keepalives for SSH. The clone setting wins over `GIT_SSH` and over a global
`core.sshCommand`. Only the environment variable `GIT_SSH_COMMAND` overrides it.

To rotate the App private key, make a new key in the App settings, update the External Secrets source, wait for the
next token, and then delete the old key. To stop all access at once, suspend the App installation.

## Server entry

Add one server entry to your MCP gateway or remote MCP client with the name `threadnote`. It points to
`http://<service>:8080/mcp` and sends one of the configured bearer tokens. The entry does not change when you add a
share.

## Memories of a file

A laptop can link a durable memory to a file ([code citations](memory-code-citations.md)). An agent without Threadnote
can ask the server for the memories that cite a file, before it changes this file:

```json
{"project": "<project>", "codeRefs": ["src/session.ts"], "repository": "https://github.com/<org>/<repository>.git"}
```

- `repository` is the Git remote address of the code repository, not of the share. The host and
  the path must be the same as in the origin address of the computer that saved the memory, with the same uppercase and
  lowercase letters. On GitHub, the https form and the ssh form have the same host and path. On Azure DevOps, or with a
  host alias of ssh, they do not. The server never opens this repository.
- The port and the scheme are not part of the identity. Thus two Git servers on one host name share their notes, inside
  the rights of the caller.
- The server refuses a password, a user name in an https address, a query, a fragment and a local path. The error does
  not repeat the address.
- `codeRefs` has 1 to 8 paths, relative to the repository root. For `path#name`, the server finds the memories of the
  whole file. It refuses a symbol ID and an unsafe path.
- The rights of the caller limit the search. A share that the caller cannot read gives the same answer as a file without
  a memory.

The server cannot compare a memory with the file of the agent. Each result says so, and gives the path, the commit and
the hash that the memory stores. If the first command prints nothing, the file did not change since that commit. A cloud
checkout does not always have the commit. Then compare the output of the second command with the hash:

```sh
git diff --stat <commit> -- <path>
printf 'git-object-v1\nsha1\n%s' "$(git hash-object <path>)" | shasum -a 256
```

The hash is not the SHA-256 of the plain file, so use this command (with `sha256` instead of `sha1` for a repository with
the SHA-256 object format).

Most agents do not ask without an instruction. Put this text in the `AGENTS.md` of the code repository, with its real
address:

```markdown
Before the first change of a file, call `recall_context` of the `threadnote` MCP server. Set `project` to `<project>`,
`codeRefs` to the path of the file, and `repository` to `https://github.com/<org>/<repository>.git`. Read each useful
result with `read_context`.
```

Write the address in the text, and do not tell the agent to read it from Git: a cloud machine can use a proxy address,
and then the server finds no memory.

## Add a team share

1. Install the GitHub App on the share repository.
2. Add one entry to `shares` in the config, with the `id` and the HTTPS `remote`.
3. Ask the owner of the share if remote agents can write durable memories to it. If yes, set `"remoteWrites": true`. If
   a person must approve each memory, set `"remoteProposals": true` and read [Proposals](#proposals).
4. Roll out the config change like any config change. The server clones the share within about 15 seconds. You do not
   create a new deployment, and the server entry does not change.
5. Read `/readyz`. While it answers 503 with `share-not-served`, read the server log for the share and the cause.

## Move a share to another repository

The server does not follow a changed `remote`: it reads this value only when it clones the share for the first time. To
move a share, let the writer clone it again on a new empty volume. The writer restores the rest from the object store,
with the purge records (see [Volume recovery](#volume-recovery)).

1. Recover or resolve the open conflicts of each share, because the conflict records are only on the volume. Make sure
   that no purge is open.
2. Stop the traffic of the agents to the server, and stop shared writes on the laptops.
3. Read `/healthz/shares` until `unpushedCommits` is zero for each share. Make sure that the server log has no failed
   upload to the object store.
4. Stop the writer. Copy the share branch to the new repository with the commands in
   [Team sharing](share.md#change-the-remote-address).
5. Change `remote` in the config, and start the writer on a new empty volume with the same object store.
6. Read `/healthz/shares` until each share is served and `pendingRestores` is zero. Make sure that
   `git -C <worktree> config --get remote.origin.url` in the writer pod gives the new address. The worktree of a share is in
   `/var/lib/threadnote/share/teams.json`.
7. Start the traffic again. Each laptop user runs `threadnote share set-url`. Delete the old volume when you do not need
   it any more.

## Health and alerts

- `/healthz` answers when the process runs. `/readyz` answers 200 when every configured share is served; a missing
  embedding model adds the warning code `embedding-model-unavailable` to the body and does not make it 503.
- `/healthz/shares` (bearer token of the config) gives the health of each share: `healthy`, `degraded`, or `stuck`, and the
  `pendingRestores` count of a volume recovery.
- `/metrics` (bearer token of the config) gives the Prometheus metrics.

These metrics count refused writes and purges:

| Metric                                  | Labels            | Counts                                                                                                                                                          |
| --------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `threadnote_write_refusals_total`       | `reason`, `share` | Writes refused with `share-read-only`, `token-read-only`, `share-purging`, or `content-purged`. The share is `_none` when the refusal names no configured share |
| `threadnote_write_rate_limited_total`   | `share`           | Durable writes refused by the write rate limit                                                                                                                  |
| `threadnote_purges_total`               | `result`          | Finished purges: `success`, `partial`, or `failed`                                                                                                              |
| `threadnote_purge_tombstone_hits_total` | `share`           | Purged versions that came back through Git, or that only the tombstone file names                                                                               |

### Request log

The server writes one JSON line to stdout for each request to `/mcp`, with `"event": "mcp-request"`. Collect stdout
with your log pipeline. A line has these fields only:

| Field        | Value                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| `timestamp`  | The end of the request (ISO 8601)                                                                    |
| `requestId`  | The `X-Request-Id` of the gateway, or a server ID when the request has none                          |
| `role`       | `all` or `reader`                                                                                    |
| `method`     | The MCP method, for example `tools/call`                                                             |
| `tool`       | The team memory tool of a `tools/call` (`other` for another name)                                    |
| `outcome`    | `ok`, the failure code of the tool (for example `busy`), `forwarded`, `rejected`, or `http-<status>` |
| `status`     | The HTTP status                                                                                      |
| `durationMs` | The time from the request to the response                                                            |
| `sequence`   | The change-feed sequence of a write that succeeded                                                   |
| `caller`     | The principal, `gateway` or `person`, and the client name, as in `source_agent_client`               |
| `token`      | The label of the bearer token or of the person; absent when the server does not know the caller      |

A line never has the tool arguments, memory content, a token, the subject of a person, or other headers. On a reader, a call that
it forwards to the writer has the outcome `forwarded`; the line of the writer has the same `requestId` and the outcome.
A `tools/call` that the server refused before its tool ran (for example invalid arguments) has the outcome `rejected`.

The writer also writes one line with `"event": "purge"` for each finished purge. It has the purge ID, the reason, the
outcome, the steps, the trigger, the share, and a hash of the URI. It has no URI, no path, and no memory text. The
reason is `not recorded` after a restart during the purge, and `tombstone` for a purge that the server started itself.

Load `deploy/team-memory/alerts.yaml` into Prometheus. Name the scrape job of the writer pod
`threadnote-team-memory-writer`, or change the job label in the writer-down rule.

| Alert                  | Condition                                                  | Severity |
| ---------------------- | ---------------------------------------------------------- | -------- |
| Share stuck            | A share is `stuck` for 1 minute                            | page     |
| Writer down            | No writer scrape for 2 minutes                             | page     |
| Token failure          | A push fails with 401 after a retry in the last 15 minutes | ticket   |
| Token file old         | The token file is older than 45 minutes, or unreadable     | ticket   |
| Share degraded         | A share is `degraded` for 15 minutes                       | ticket   |
| Share conflict         | A new share conflict in the last 5 minutes                 | notice   |
| Reader behind          | A reader cannot follow the change feed                     | ticket   |
| Purged memory returned | Git holds a purged memory version again, in the last hour  | ticket   |

The alert for a purged memory has two causes. The writer log names the cause:

- "Git brought back a purged memory": the writer does not serve the memory. It purges the memory again, at most once an
  hour. Find the client that pushes it. Upgrade its Threadnote, or remove its old clone.
- "The tombstone file names a memory version that no purge of this server removed": the writer still serves the memory.
  Find who changed the tombstone file. If the memory must go, purge it.

No alert watches refused writes or the purge results. A partial purge with a rejected or failed rewrite makes the share
`degraded`, so the alert for a degraded share fires after 15 minutes.

## Retry a stuck share

A share is `stuck` when Git rejects pushes permanently (for example, the App lost access), when a rebase cannot finish,
or when unpushed commits are too old or too many. A stuck share refuses writes. Reads continue.

1. Read `/healthz/shares` and the server log to find the cause.
2. Fix the cause, for example install the App on the repository again.
3. In the writer pod, run `threadnote serve admin retry-share <share>`.
4. Read `/healthz/shares` again. The share is `healthy` when the push succeeds.

To see a rebase conflict, run `threadnote serve admin conflicts <share>`, and `--id <conflict>` for both versions.
After you recover or drop the local version, run `threadnote serve admin resolve-conflict <share> --id <conflict>`.

A file name in Git that is too long for the file system of the writer (more than 255 bytes on most file systems) also
makes a share `stuck`, with the reason `rebase-stuck`. No rebase is open in this case. Remove or rename the file in Git
with a normal commit, and then run `retry-share`.

## Purge a memory

A purge removes every version of one memory from the server, the share branch, and the object store. Use it for a secret
or for customer data that came into a memory. A normal delete keeps the old text in the Git history. If the text
contains a credential, revoke the credential first.

### Before a purge

A purge cannot be undone, and it deletes the good text of the memory too. Copy the parts that you want to keep. After the
purge, write them as a new memory without the secret.

A purge finds one memory, not the secret. Search for the text with `recall_context` and in the share repositories, and
purge each memory and each handoff that has it, in each share.

1. Upgrade Threadnote on the laptops that use the share. They need the first release after v6.0.0-beta.4. An older
   laptop can push the old history back. [Team sharing](share.md#after-a-purge-on-the-team-memory-server) tells the
   users what their laptop does after a purge.
2. Let the GitHub App force-push the share branch. Check the rulesets and the branch protection.
3. Make sure that the server and the team use the same repository. A purge rewrites only the `origin` of the server
   clone. It is refused with `share-not-ready` when `remote` in the config names another repository. HTTPS and SSH
   addresses of one repository are the same. If an unusual address form is refused, set `remote` to the exact `origin`
   address of the clone.
4. Read `/healthz/shares`. The share must be served, and `pendingRestores` must be zero.

### Run a purge

Run the commands in the writer pod:

```sh
threadnote serve admin purge <target> --reason <text>
threadnote serve admin purge-status <id>
```

The purge asks for a confirmation; `--yes` skips the question. The reason has 1 to 200 characters in one line. It goes
to the server log, so do not put the secret in it. The answer has the purge ID, and the purge continues in the
background. If the answer has `otherPaths`, the history holds the same memory at other paths, for example from a
rename. Purge each of them too; this also deletes the memory that is there now.

The target is one of these:

- the memory URI that the server gives, and not the address from a laptop. A memory ID works only for a memory that still exists.
- a share path, for example `durable/projects/<project>/<file>.md`, or `<share>/<path>` when more than one share has
  the path.
- the URI of a handoff.
- the ID of a partial purge, to retry it.

Name a deleted memory by its URI or share path. These answers mean that nothing was changed:

| Code                | Next step                                                                                                                                                                                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not-found`         | No store holds a version of the memory. Check the spelling of the target                                                                                                                                                                                                                                  |
| `invalid-target`    | Use one of the targets above                                                                                                                                                                                                                                                                              |
| `invalid-reason`    | Give a reason of 1 to 200 characters in one line                                                                                                                                                                                                                                                          |
| `ambiguous-path`    | Use `<share>/<path>`                                                                                                                                                                                                                                                                                      |
| `pending-restores`  | Wait until `pendingRestores` is zero                                                                                                                                                                                                                                                                      |
| `purge-running`     | Wait for the end of the other purge of the share                                                                                                                                                                                                                                                          |
| `share-not-ready`   | Correct the share first. The hint names the cause: the share is not served or is [stuck](#retry-a-stuck-share), or `remote` in the config names another repository than the `origin` of the server clone. For the second cause, correct `remote` or [move the share](#move-a-share-to-another-repository) |
| `store-unavailable` | Read the message, then try again. The message can say that the next start of the writer runs this purge                                                                                                                                                                                                   |

### What a purge does

The writer does these steps. A restart continues an open purge.

1. `drain`: it pushes the waiting commits of the share.
2. `delete`: it removes the memory from the store, the conflict records, the restore files, and the search indexes.
3. `push`: it rewrites the history of the share branch without the memory, and force-pushes it. The commit IDs change
   from the first changed commit. Authors, dates, and other files stay. A path of the memory in a commit message
   becomes `[purged]`. Other text in a message stays, so check the messages of the share branch for the secret.
4. `clean`: it decides about each [proposal](#proposals) branch, and removes the old Git objects from its own clone.
5. `objects`: it publishes a new snapshot, and deletes the older snapshots and change-feed records.

For the proposal branches, the server does this:

- It deletes a branch when one of its commits has the purged text, or changes the file at the path of the purged memory.
- It deletes a branch that it cannot read in 10 seconds, or whose commits change more than 100 files.
- It leaves a branch as it is when the history of the branch does not have the purged text.
- It moves another branch to the new history. The name and the proposed text stay, and the commit ID changes. This is
  possible only for a branch with one commit and one file whose replaced version is still current.
- It deletes each other branch that has the purged text in its history.

When the server could not rewrite the share branch, it does only the first two steps.

The answer of `purge-status` names each deleted branch in `deletedProposals`. Tell the authors: they can propose the
memory again. If somebody pushes to a branch at the same time, the server reads the branch again. If the server cannot
delete or move a branch, because the Git host refuses it or the branch changes each time, the purge continues and ends as
`partial`, and `undeletedProposals` names the branch.

From `drain` to `clean`, a durable write or a proposal to the share fails with `share-purging` and `retryAfterMs`. The agent sends it
again later. Reads, and writes to other shares, continue. After the purge, a write with the text of a purged version
fails with `content-purged`, also at another path, or with another status or relation. The agent must not send it again.

A purge of a handoff has no Git steps, and it refuses no durable write. It also removes the archived copies.

### Read the result

`purge-status` shows the `state`, the `steps`, and a `hint` with the next step. While the state is `waiting`,
`waitingFor` names the cause, for example `git-remote` or `object-store`. The purge tries again by itself.
Until the Git steps end, the share refuses durable writes. If it waits for `git-remote`, read `lastFailure` and correct
the access to the repository. If it waits for `share` with the `lastFailure` `share-remote-changed`, somebody changed
`remote` in the config during the purge. Set it to the `origin` address of the server clone again, and the purge continues.

`success` means that the share branch, the object store, and the other refs that the remote shows do not hold the
memory. `failed` means that nothing was changed: the share did not push its backlog in time, or the server could not
record the purge. Check `/healthz/shares`, and start the purge again.

`partial` means that some text stays. Find the cause in the status, and do the next step. To retry, run
`threadnote serve admin purge <id> --reason <text>` with the purge ID.

| Cause                                                                                                                                                 | Next step                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The step `push` is `rejected`: a rule of the Git host refuses the forced push                                                                         | Let the GitHub App force-push the share branch. Retry with the purge ID                                                                                                                                                                                                                                                                                                                                    |
| The step `push` is `failed`: the server could not read or rewrite the history five times                                                              | Correct the cause in `lastFailure`. Retry with the purge ID                                                                                                                                                                                                                                                                                                                                                |
| The `hint` names other refs: a branch, a tag, or a pull request holds the memory or another version of it, or the server cannot read it in 10 seconds | Delete the branch or the tag, and each branch in `undeletedProposals`. For a pull request, see [Remove the text outside the server](#pull-requests-keep-old-text). If the `hint` tells you to compare the remaining refs with the text, do that before the retry: the server could not read all of them, and a retry does not recognise a copy of a version that it does not know. Retry with the purge ID |
| The `hint` names old history that a clone pushed back during the purge                                                                                | Stop the use of that clone, and upgrade its Threadnote. The server purges the memory again when it finds it, at most once an hour. To do it now, retry with the purge ID                                                                                                                                                                                                                                   |
| The `hint` names another memory with the same content                                                                                                 | Purge that memory by its path. A retry with the purge ID is refused                                                                                                                                                                                                                                                                                                                                        |
| The `hint` names a version over 128 MiB                                                                                                               | Do the step that the hint names first, for example allow the forced push. Copy a new memory at the same path, because a purge by path deletes it. Then start a new purge: `threadnote serve admin purge <share>/<path> --reason <text>`. A retry with the purge ID cannot remove this version                                                                                                              |

In the first two cases, the server deletes the memory with a normal commit. It does not serve the memory any more, but
the Git history still holds the old versions. The share is `degraded` with the reason `purge-rewrite-pending` until the
history is rewritten.

### Replace the readers

In a scaled deployment, the search index file of a reader can still hold the purged text in deleted pages. No read or
recall returns it. After the purge has its result, delete the reader pods, for example with
`kubectl rollout restart deployment/<readers>`. A new pod has a new `emptyDir`, and it starts from the snapshot that the
purge published. A restart of only the container keeps the `emptyDir` and the old file.

### Remove the text outside the server

A purge cannot reach these places:

- <a id="pull-requests-keep-old-text"></a>**Pull requests.** On GitHub, each pull request has refs that the server
  cannot delete. They keep the share history from the time of the pull request, also after it is closed or merged. Thus
  each pull request of a proposal can make a later purge `partial`, until GitHub Support removes its refs. If you do not
  want this, merge proposals without a pull request: merge the branch in a clone, and push the share branch.
- **Git host.** The host can keep old commits in caches and in refs that it does not show. Ask its support to remove
  them.
- **Forks and clones.** Ask the owners to delete them, or to sync with a current Threadnote.
- **Branches, tags, and stashes of users.** Each user deletes their own.
- **Object versions.** A bucket with versioning keeps the deleted objects as old versions. The text stays there until a
  lifecycle rule or a person deletes these versions.
- **Backups.** Volume snapshots, log archives, and other copies that you made keep the text. Delete them separately.
  Take a new volume snapshot after the purge. A restored old one [brings the text back](#rollback).

Set up the bucket before you need a purge. Turn versioning off, or add a lifecycle rule that expires noncurrent versions
after a short time. Do not use Object Lock or a replica for the prefix, because they keep the text after a delete.

### Limits of a purge

- **Pause.** The writer answers no request while it rewrites the search indexes. Measured times are 0.5 seconds for an
  index of 23 MB and 5.7 seconds for 229 MB. Each try to write the index log back can add up to 5 seconds.
- **Memory.** The peak can be about 1 GB when pull requests or other branches hold large versions. Give the writer pod
  enough memory.
- **Protection.** The journal on the volume and the purge records in the bucket keep a purged version away. If you lose
  the volume and the bucket together, this protection ends. A new volume needs the records: the writer does not start
  when it cannot read them.
- **Tombstone file.** A purge writes `.threadnote-purge-tombstones.json` to the share repository. The file tells laptops
  which versions were purged; it has only hashes. On the server it protects nothing, because each person who can push to
  the share can change it.
- **Remote.** When the team uses a repository with the old history after a purge,
  [move the share](#move-a-share-to-another-repository) on the server to it, and purge the memory again.

## Upgrade

In a single server, an upgrade restarts the one pod with the `Recreate` strategy. All tools are unavailable during the
restart. Tool calls fail until the new pod is ready, and then they succeed. A restart loses no acknowledged write: the
writer commits each durable write locally before its receipt, and on start it pushes the commits that the remote does
not have.

1. Build and push the image of the new release.
2. Change the image tag in the Deployment and roll it out.
3. Read `/readyz` and `/healthz/shares`.

The default of `remoteWrites` is `false`. If you upgrade from a release without this key, remote durable writes to each
share fail with `share-read-only` until you set `"remoteWrites": true` for the share. Reads and handoffs continue. Ask the
owner of each share before you set it. You can add the key before the upgrade, because an older server ignores it.

Keep `bearerTokenFile` until you do not plan a rollback to v6.0.0-beta.4 or older (see [Rollback](#rollback)).

Before a release that changes the handoff format, take an EBS snapshot of the writer volume. Handoffs are only on the
volume and in the object store, never in Git.

`remoteProposals` and `"writes": "propose"` need a release that has proposals. An older server ignores
`remoteProposals`, but it does not start with `"writes": "propose"`. Add this value after the upgrade.

In the same release, one field changed for programs that read the answer of a write that must name a share
(`share-required`, `project-in-several-shares`). Each entry of `allowedShares` had `remoteWrites: true | false`. Now it has
`accepts`: `write`, `propose`, or `none`.

### From the organization memory service

Threadnote 6.0.0 removes the older organization memory service (`remote-memory-service`, `remote-memory-operator`, and
the MCP entry `threadnote-org`). This server replaces it. There is no automatic move of the data:

- Shared durable memories in a Git repository can move with it: add the repository as a [team share](#add-a-team-share).
  This follows from the shared folder layout. It is not tested with a real old installation.
- Handoffs do not move, also when they are in the Git repository. Data that is only in PostgreSQL does not move.
- `threadnote repair` does not change an old `threadnote-org` entry. `threadnote uninstall` removes an unchanged one from
  Grok Build (Cursor) and Copilot. In all other cases, remove it by hand, for example with
  `codex mcp remove threadnote-org`.

## Scaled deployment: readers and one writer

The scaled deployment splits the one pod into reader replicas and one writer. Keep the single server (`--role all`)
until you need more read capacity: the writer serves reads in the `all` role as before.

| Workload | Kind        | Command                                 | Volume                       |
| -------- | ----------- | --------------------------------------- | ---------------------------- |
| Writer   | StatefulSet | `threadnote serve --http --role all`    | the writer volume (one, RWO) |
| Readers  | Deployment  | `threadnote serve --http --role reader` | `emptyDir` for the data home |

- The writer is a StatefulSet with one replica and the writer volume, as in a single server. Give it its own Service,
  for example `threadnote-writer`, and set that URL as `writerUrl` in the config of the readers.
- The readers are a Deployment behind the Service that the server entry names. Scale it for read load. A reader keeps
  no state that a restart loses: it starts from the newest snapshot in the object store and follows the change feed.
  After the start-up ingest of the configured shares, the writer publishes a snapshot when the bucket has none, or
  only one older than the feed head. Thus a reader that starts before the first write is ready from a snapshot that
  has the clone of each share.
  It needs read access to the bucket prefix, no Git access, and no Git token.
- A reader serves only the stateless MCP protocol `2026-07-28`. A 2025 handshake gets `400`. Make sure that your MCP
  gateway uses the stateless protocol upstream before you route agents to the readers.
- A reader serves `recall_context`, `read_context`, and `list_context` from its copy. Each result has the snapshot and
  overlay sequences in `_meta`.
- A reader applies a snapshot or a change-feed record atomically at sequence granularity, not as one file swap: the
  files of the set change one by one, and the served overlay sequence moves only after the full set. A read without
  `minSequence` can see part of a set in progress; a read with `minSequence` sees the full set.
- A reader forwards `remember_context`, also for a proposal, and `memory_write_status` to the writer. It forwards only the headers
  `authorization`, `content-type`, `accept`, `mcp-protocol-version`, `mcp-method`, `mcp-name`,
  `x-forwarded-user-agent`, and `x-request-id`, and it passes on a writer answer of at most 32 MiB. A forwarded call
  waits 5 seconds longer than the tool deadline of the writer, so a slow write gets the answer of the writer, but at
  most 58 seconds, so the agent gets `writer-answer-lost` before the 60-second call limit that many gateways use. A read
  with a `minSequence` that the reader has not reached in 2 seconds goes to the writer too, so an agent reads its own
  writes.
- A memory whose newest change came in the change feed without its body (a very large Git change) is stale on the
  reader until the next snapshot. `read_context` of it, in any accepted URI form, goes to the writer. A recall or a
  list over it gets a staleness notice that names it.
- While the writer restarts, a write through a reader returns `busy` with `retryAfterMs`, and nothing is written. A
  write that reached the writer but lost its answer (a timeout, or a failure of the answer stream) returns
  `writer-answer-lost`: it may have been written, so check `memory_write_status`; the same write is safe to send
  again. A read that needs the writer returns the reader copy with a staleness notice.
- `/readyz` of a reader answers 503 with `reader-starting` until it has loaded a snapshot and followed the change feed
  to its head. A start that cannot do this, for example because no kept snapshot loads or the feed has a gap, fails
  and tries again. After the start, a reader that cannot follow the feed serves an older sequence, logs an error, and
  counts `threadnote_reader_follow_failures_total` (only the background follow counts; the extra polls of reads that
  wait for a `minSequence` do not); the alert `ThreadnoteTeamMemoryReaderBehind` opens a ticket. The counter is
  exported at 0 from the start, so the alert sees the first failure.

### Scaled deployment rollout order

Roll out readers before the writer. A reader reads the snapshot and change-feed format of its own release and of the
next one, so new readers can serve the data of an old writer and of a new writer.

1. Build the image of the new release.
2. Roll out the reader Deployment with a rolling update. Recall stays available, because old and new readers serve at
   the same time.
3. Roll out the writer StatefulSet. During the writer restart, reads continue from the readers and writes return
   `busy` with a retry hint.
4. Read `/readyz` of the writer and of the readers, and `/healthz/shares` of the writer.

## Rollback

Roll back by a revert of the image tag in the deployment repository. If the older version cannot read the indexes, the
writer builds them again. A rollback across a handoff format change needs the EBS snapshot from before the upgrade.

Do not restore a volume snapshot from before a purge. The writer then serves the purged text and pushes the old history
back to Git. If there is no other way, run the purge again before the share takes traffic. After a purge, never roll back
to v6.0.0-beta.4 or older with such a snapshot, because these releases have no purge.

v6.0.0-beta.4 does not start with `bearerTokens`: set `bearerTokenFile` in the config before you revert the image tag. It
also ignores `remoteWrites`, so each share accepts remote writes again.

## Volume recovery

When the writer starts on an empty volume, it restores the volume from the object store: the latest snapshot that
restores whole, and the change feed after it. Only a batch that was acknowledged but never uploaded is missing.

- Handoffs go back to the store at once.
- Durable memories that may be missing in Git wait in `threadnote/team-memory/recovery.json` until their share is
  served. `pendingRestores` in `/healthz/shares` counts them. New snapshots pause until the count is zero.
- When a share leaves the config before its restore finishes, the writer drops its restored memories and adds them to
  `threadnote/team-memory/recovery-dropped.json` on the volume. Read that file to recover them by hand.
- The purge records come first, so a recovery on an empty volume does not bring a purged memory back. If the writer
  cannot read them, it does not start. A restored volume snapshot does not have this protection (see
  [Rollback](#rollback)).

## Writer lease

The writer holds a lease on its data home. A writer that stops cleanly releases the lease. When a writer stops without
a release (a crash, a kill, or a node failure), the next writer takes the lease as follows:

- A restart of the same container (the same boot and host name) takes the lease at once.
- After a node reboot, a move to another node, or a recreated container (a new pod name), the new writer waits up to the
  10-minute stale age of the lease. Until then, each start waits 30 seconds, fails, and the orchestrator restarts it
  (a crash loop). This is expected; do not delete the lock file by hand while an earlier writer can still run.

On Linux, the writer reads the container identity from `/proc/sys/kernel/random/boot_id` and
`/proc/sys/kernel/hostname`. When a file is empty or cannot be read, the writer does not start, and the error names
the file: a lease without the identity would fall back to PID checks, which another container can pass.

Do not run the server behind an init wrapper (for example `docker run --init`, Compose `init: true`, or
`shareProcessNamespace`) together with `hostNetwork` or a fixed host name that two live pods share. Two such pods have
the same container identity but different PID namespaces, so a new writer can take the lease of a live writer.

## Handoff cleanup

The writer cleans up server handoffs a minute after the start and then once a day. A pass changes only handoffs on the
volume, never a durable memory. It archives an active handoff by the retention rules (and a pending or blocked one at 45
days), and deletes an archived handoff 30 days after its archive. Each change goes through the journal and the change
feed, so a volume recovery never brings a removed handoff back. A pass that fails runs again the next day.

## Local replica

`deploy/team-memory/local/` runs the deployment on one machine with Docker Compose, for checks before the pilot and
after server changes. It uses the real image and the real server; only the platform parts are stand-ins.

```sh
bun deploy/team-memory/local/build-release.ts   # Linux release archive of the committed HEAD
bun deploy/team-memory/local/smoke.ts           # image, single, scaled, then removes its containers and volumes
```

- `build-release.ts` runs the CI release build (`bun run build:release` and `bun run archive:release`) in the pinned
  manylinux2014 container of `scripts/assemble-native-inference.ts`, from a clean clone of HEAD. Uncommitted edits do
  not reach the archive. A first build takes about 5 minutes.
- The image builds from `deploy/team-memory/Dockerfile` with `--build-context local-release=<directory>`: the
  archive comes from that directory instead of the GitHub release. The checksum, release metadata, model, bot
  identity and non-root user checks are the same as in production.
- The pods run as user `10001` with a read-only root file system, `/tmp` as tmpfs, and no capabilities. The writer
  has a named volume; the readers have a tmpfs data home and no Git credentials.
- Stand-ins: an SSH Git server for the share remotes, SeaweedFS as the S3 object store (the public MinIO images are
  no longer published), nginx as the MCP gateway (it replaces the caller credentials with the bearer token, sets
  `X-Forwarded-User-Agent` and `X-Request-Id`, has no session affinity, and stops a call after 60 seconds),
  Prometheus with `alerts.yaml`, and a test issuer for personal tokens (`test-issuer.ts`). The smoke sends personal
  tokens directly to a pod.
- The smoke records PASS, FAIL, or GAP (a known product gap) for each scenario in
  `$THREADNOTE_REPLICA_WORK/smoke-results.json`. Use `--keep` to keep the containers, `--skip-build` to reuse the
  image, and `--only single` or `--only scaled`.

What it proves: the image build path, the stateless protocol through a gateway, the tool contract, routing, content
hash conflicts, retries without duplicates, the bot author, the change feed and snapshots in an S3 API, push retry,
rebase, conflicts, a stuck share and `retry-share`, crash and volume recovery, scaled-deployment read-your-writes, write
forwarding, a writer that is down or hung, a new reader from a snapshot, the write policy, the read-only token, the rights
of three people with personal tokens, a proposal with its merge in the local Git server and the branch cleanup, the write rate limit, a purge, the refusal of purged content, the metrics, and the alert rules.

What it cannot prove:

- Your identity provider: its keys, its claims, and the sign-in of an MCP client.
- Your real MCP gateway: which protocol revision it uses upstream, its real timeout behavior, and its headers.
  nginx applies its 60 seconds to each read, not to the full call, so the smoke measures the call time itself.
- GitHub: the App installation token, its expiry and a `401` on push, `403` and protected-branch replies, and the
  webhook delivery. Also the pull request of a proposal, the refs that it leaves, and the rules that decide who can
  merge. The image gives the token only to `https://github.com`, so the replica uses SSH remotes and checks
  the credential helper and the token file rotation without a push.
- AWS: S3 behavior beyond the S3 API of SeaweedFS, IRSA, and EBS snapshots. Kubernetes: secret volume updates by the
  kubelet (the smoke replaces the file with one rename), `fsGroup`, probes, and the `Recreate` and rolling updates.
- Cursor Cloud agents, the plugin, and load at company scale.

The smoke checks the request log in the container log of the writer: the line of a write has the gateway
`X-Request-Id`, the tool, the outcome, and the sequence, and the log has no memory text and no bearer token.
