import type {DocsArticle, DocsSection} from './docsTypes.js';

const operatorGuideUrl = 'https://github.com/threadnote/threadnote/blob/main/docs/team-memory-server.md';
const shareGuideUrl = 'https://github.com/threadnote/threadnote/blob/main/docs/share.md';

/** The laptop side of a purge and of a moved repository; the team sharing section shows it. */
export const shareHistoryDocsArticle: DocsArticle = {
  id: 'share-history-changes',
  title: 'Follow a purge or move the repository',
  summary: 'Sync a laptop after an operator purged a memory, and change the address of a team repository.',
  keywords: ['purge', 'rewritten history', 'share set-url', 'move repository', 'tombstone'],
  body: [
    {
      type: 'code',
      language: 'sh',
      code: `# After a purge, when the automatic sync stops with a warning:
threadnote share sync

# After the repository moved:
threadnote share set-url git@github.com:org/new-team-memories.git`,
    },
    {
      type: 'list',
      items: [
        'A purge on the remote memory server rewrites the Git history of the share. Before a purge, upgrade each laptop to the first release after v6.0.0-beta.4. An older release can push the old history back.',
        'The automatic sync follows a purge by itself only when you have no local work. `threadnote share sync` names the memories that it removes, keeps your other local changes, and pushes them.',
        'After a forced push without a purge record, `threadnote share sync` names the files that the new history does not have, and removes nothing. Add `--accept-rewrite` only when the files must go.',
        'The sync reports the copies that it cannot remove, such as renamed copies, some conflict backups, branches, tags, stashes, and linked worktrees. Clean them up yourself.',
        'Never delete the file `.threadnote-purge-tombstones.json` in the share, and never replace it with an older version.',
        '`share set-url` accepts only a remote that contains the history of the share. For an empty repository, it prints the commands that copy the share branch first.',
      ],
    },
    {
      type: 'paragraph',
      text: 'See the [team sharing guide](' + shareGuideUrl + ') for each case and the known limits.',
    },
  ],
};

export const teamMemoryServerDocsSection: DocsSection = {
  id: 'team-memory-server',
  title: 'Remote memory server',
  description: 'Run one remote Threadnote memory service for Cursor Cloud agents.',
  articles: [
    {
      id: 'team-memory-server-setup',
      title: 'Remote memory server setup',
      summary:
        'Deploy one `threadnote serve --http` image behind an MCP gateway, bootstrap its Git repositories, object store, and token, and give Cursor Cloud agents the memory contract.',
      keywords: [
        'serve --http',
        'MCP gateway',
        'Kubernetes',
        'Git host app',
        'S3 object store',
        'reader',
        'writer',
        'Cursor Cloud',
      ],
      body: [
        {
          type: 'note',
          text:
            'The server needs a Threadnote release that includes `threadnote serve --http`. The image build takes a published release version and its checksum, so build it only after such a release exists. This page is a short setup guide. The [operator guide](' +
            operatorGuideUrl +
            ') in the repository has the full detail.',
        },
        {type: 'heading', text: 'What it is'},
        {
          type: 'paragraph',
          text: 'Remote coding agents, such as Cursor Cloud agents, use Threadnote team memory through one MCP server entry named `threadnote`. A client reaches it through an MCP gateway, or any remote MCP client, that calls a Streamable HTTP endpoint with the stateless protocol `2026-07-28`, sends a bearer token, and may add identity and request headers. The service runs one image with `threadnote serve --http`. The agents need no Threadnote installation, no share clone, and no repository credential.',
        },
        {
          type: 'table',
          headers: ['Part', 'Purpose'],
          rows: [
            [
              'Git share repositories',
              'The source of truth for durable memories. Laptops and the server use the same repositories.',
            ],
            ['S3 bucket', 'Holds the change feed and the index snapshots. Readers start from them.'],
            ['Writer', 'The only process that changes the data home. It commits, pushes, and publishes snapshots.'],
            [
              'Reader',
              'Serves `recall_context`, `read_context`, and `list_context`. It forwards write tools to the writer.',
            ],
          ],
        },
        {type: 'heading', text: 'Architecture'},
        {
          type: 'code',
          language: 'mermaid',
          code: `flowchart TD
    accTitle: Remote memory server architecture
    accDescr: Remote agents call an MCP gateway or client with the stateless protocol. Readers serve reads and forward writes to one writer. The writer commits to the Git share repositories and publishes the change feed and snapshots to the S3 bucket. Readers start from the snapshots and follow the change feed. A single server runs the reader and writer roles in one pod.
    Agents["Remote coding agents"] --> Client["MCP gateway or remote MCP client"]
    Client -->|Stateless MCP 2026-07-28| Readers["Readers<br/>--role reader"]
    Readers -->|Forward writes| Writer["Writer<br/>--role all"]
    Writer -->|Commit and push| Git[("Git share repositories")]
    Writer -->|Change feed and snapshots| S3[("S3 bucket")]
    S3 -.->|Start from snapshot, follow feed| Readers`,
        },
        {
          type: 'list',
          items: [
            'The diagram shows the scaled deployment. In a single server, the client calls the writer directly and there are no readers.',
            'Single server: one pod runs every role (`--role all`) with one volume for the data home. Use it for small teams. Start here.',
            'Scaled deployment: a reader Deployment (`--role reader`) serves reads and forwards writes to one writer StatefulSet (`--role all`) through `writerUrl`. Move to it when read load needs more replicas.',
            'A reader serves only the stateless MCP protocol `2026-07-28`. Check that your gateway or client uses it before you route agents to readers.',
          ],
        },
        {type: 'heading', text: 'Bootstrap'},
        {type: 'heading', text: '1. Prerequisites'},
        {
          type: 'list',
          items: [
            'Kubernetes or any container host that can run one container with a writable volume. The examples use Kubernetes.',
            'An S3-compatible bucket, and an access key that can read and write only the bucket prefix.',
            'A Git host app or token with contents write access, limited to the share repositories. The examples use a GitHub App.',
            'An MCP gateway, or an MCP client configuration, where you can add one server entry.',
          ],
        },
        {type: 'heading', text: '2. Build the image'},
        {
          type: 'code',
          language: 'sh',
          code: `docker build -f deploy/team-memory/Dockerfile \\
  --build-arg THREADNOTE_VERSION=<version> \\
  --build-arg THREADNOTE_RELEASE_SHA256=<sha256> \\
  --build-arg THREADNOTE_GIT_APP_SLUG=<app slug> \\
  --build-arg THREADNOTE_GIT_APP_ID=<bot user id> \\
  -t <registry>/threadnote-team-memory:<version> .`,
        },
        {
          type: 'paragraph',
          text: 'All four build arguments are required. The build fails when the release archive has a different checksum. The App slug and bot user ID set the author of server commits. Build one architecture per build. The image runs as the non-root user `10001` on port 8080.',
        },
        {type: 'heading', text: '3. Create the config'},
        {
          type: 'paragraph',
          text: 'Mount a ConfigMap at `/etc/threadnote/team-memory/config.json`. The `objectStore` is required. Add `writerUrl` only for readers in a scaled deployment. It is the origin of the writer Service, for example `http://threadnote-writer:8080`.',
        },
        {
          type: 'code',
          language: 'json',
          code: `{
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
}`,
        },
        {
          type: 'list',
          items: [
            '`remoteWrites` lets remote agents write durable memories to the share. The default is `false`: a durable write fails with `share-read-only`. Reads and handoffs work for each share.',
            '`remoteProposals` lets remote agents propose durable memories to the share. The default is `false`. The server puts each proposal on its own branch under `threadnote/proposal/`, and a person merges it on the Git host. Protect the share branch first, because only the rules of the Git host decide who can merge.',
            '`bearerTokens` has one entry for each caller group. With `"writes": false`, a token can read but cannot write: a write fails with `token-read-only`. Give such a token to a portal that many people use. With `"writes": "propose"`, a token can read and propose. For one token that can write, set `bearerTokenFile` instead.',
            '`identity` and `people` are optional. They let the server accept personal tokens of your identity provider and give each person rights for each share and for handoffs. A person cannot see a share without a right. The operator guide has the keys.',
            '`limits` sets the durable write rate of each share. The example shows the defaults. Above the limit, a write fails with `busy` and `retryAfterMs`, and the agent sends it again later.',
          ],
        },
        {
          type: 'paragraph',
          text: 'Give the S3 credentials to the pod as the environment variables `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_REGION`. The server reads only the environment, so IRSA and EKS Pod Identity do not work. Set the pod security context so the volume is writable by user `10001`, and mount an `emptyDir` at `/tmp`.',
        },
        {type: 'heading', text: '4. Mount and rotate the Git token'},
        {
          type: 'list',
          items: [
            'Make a new installation token every 30 minutes, for example with External Secrets. A token expires after one hour.',
            'Mount the secret as a volume at `/var/run/secrets/threadnote/git-token/token`. Do not use an environment variable or `subPath`, because the kubelet then cannot replace the file.',
            'The credential helper reads the file on each Git call and answers only for `https://github.com`. A new token needs no restart.',
          ],
        },
        {type: 'heading', text: '5. Deploy'},
        {
          type: 'paragraph',
          text: 'Roll out the Deployment with the `Recreate` strategy, one replica, and the volume for the data home. Read `/readyz`. It answers when the embedding model is installed and every configured share is served. For a scaled deployment, add the writer StatefulSet with its own Service and a reader Deployment that sets `writerUrl`.',
        },
        {type: 'heading', text: '6. Add the server entry'},
        {
          type: 'paragraph',
          text: 'Add one server entry named `threadnote` to your MCP gateway or client. It points to `http://<service>:8080/mcp`, uses the stateless protocol `2026-07-28`, and sends one of the configured bearer tokens. The entry does not change when you add a share.',
        },
        {type: 'heading', text: '7. Onboard a team share'},
        {
          type: 'list',
          items: [
            'Give the Git app or token access to the share repository.',
            'Add one entry to `shares` with the `id` and the HTTPS `remote`. Set `"remoteWrites": true` if the owner of the share lets remote agents write to it. Roll out the config.',
            'The server clones the share within about 15 seconds. While `/readyz` answers 503, the server log names the share that is not served yet.',
          ],
        },
        {type: 'heading', text: '8. Install the Cursor plugin skill'},
        {
          type: 'paragraph',
          text: 'A remote server cannot write files into a Cloud VM. Publish the Threadnote Cursor plugin, with its remote skills, to your team marketplace. The skills teach agents the memory contract:',
        },
        {
          type: 'list',
          items: [
            'Call `recall_context` at the start of a task, again when the task moves to a new area, and before a design, contract, or convention decision.',
            'Before the first change of a file, call `recall_context` with `codeRefs` set to the path and `repository` set to the Git remote address of the code. The result names the memories that cite the file. The operator guide has a text for `AGENTS.md`.',
            'Save a durable memory when the task makes or confirms a reusable decision or contract.',
            'Write a handoff with `remember_context` at the end.',
            'Pass `project` explicitly, because the server cannot see the checkout.',
            'Pass `share` when the project is new.',
            'After a refused write, read `failureCode`. Wait and send the write again for `busy` and `share-purging`. Do not send it again for `share-read-only`, `token-read-only`, or `content-purged`.',
            'A receipt with the state `proposed` is not a stored memory. Tell the user the name of the branch, so that a person can review and merge it.',
          ],
        },
        {type: 'heading', text: 'Operating it'},
        {
          type: 'table',
          headers: ['Task', 'How'],
          rows: [
            [
              'Health',
              '`/healthz` shows the process runs. `/readyz` shows the model and shares are ready. `/healthz/shares` and `/metrics` need a bearer token of the config and refuse personal tokens.',
            ],
            [
              'Alerts',
              'Load `deploy/team-memory/alerts.yaml` into Prometheus. It pages for a stuck share or a writer that is down, and opens a ticket when a purged memory comes back.',
            ],
            [
              'Upgrade',
              'A single server restarts its one pod, so tools are unavailable for a short time. In a scaled deployment, roll out readers before the writer, because readers read the data format of their own release and the next one. After an upgrade from a release without `remoteWrites`, remote durable writes fail until you set it to `true` for each share.',
            ],
            [
              'Purge a memory',
              'Run `threadnote serve admin purge <target> --reason <text>` in the writer pod, and read the result with `threadnote serve admin purge-status <id>`. The purge removes every version from the server, the share branch, and the object store. A purge cannot be undone. First upgrade the laptops, copy the text that you want to keep, and search for the secret in other memories. The Git app must be able to force-push the share branch.',
            ],
            [
              'Review a proposal',
              'Open a pull request from the branch that the receipt names, and merge it. The server then serves the memory and deletes the branch. To refuse a proposal, delete the branch.',
            ],
            [
              'Recovery',
              'A writer on an empty volume restores from the latest snapshot and the change feed. Retry a stuck share with `threadnote serve admin retry-share <share>`.',
            ],
            [
              'Handoff cleanup',
              'The writer archives and deletes old handoffs on a schedule. It never changes a durable memory.',
            ],
          ],
        },
        {
          type: 'paragraph',
          text:
            'See the [operator guide](' +
            operatorGuideUrl +
            ') for the pod security context, token rotation, share conflicts, the purge runbook, and rollback.',
        },
        {type: 'heading', text: 'Current limits'},
        {
          type: 'list',
          items: [
            'Every request with a bearer token of the config uses one shared caller identity, so every configured share is visible to these callers. Use personal tokens to give a person access to some shares only.',
            'Server commits use the bot account of the Git app as author. The metadata records the client name as unverified. It names the person only for a write with a personal token.',
            'All remote agent handoffs sit in one pool. Every bearer token of the config, and each person with the handoff right, can read all of them. Do not put anything in a handoff that these callers must not see.',
            'Handoffs stay on the server volume and in the object store. They never go to Git.',
            'A purge cannot remove copies in forks, clones, caches of the Git host, or old object versions of the bucket. Remove them separately.',
            'A pull request on GitHub keeps the share history from its time, also after it is closed. Each pull request of a proposal can thus make a later purge partial, until GitHub Support removes its refs. A merge without a pull request does not have this effect.',
            'Do not restore a volume snapshot from before a purge. It brings the purged text back.',
            'The server does not follow a changed `remote` of a share that it already cloned. The operator guide has the steps to move a share.',
          ],
        },
      ],
    },
  ],
};
