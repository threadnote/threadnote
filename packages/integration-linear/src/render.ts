import {Array as EffectArray} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {PRIVATE_KEY_MARKER} from '@threadnote/platform/scrubber';
import {holdsProviderCredential, normalizeProviderText} from '@threadnote/integration-core/render';
import type {LinearSourceConfig} from './config.js';
import type {createLinearClient} from './client.js';
import type {LinearComment} from './schema.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

export const LINEAR_RENDERER_VERSION = 'linear-markdown-v2';
export const LINEAR_SCRUBBER_VERSION = 'linear-credential-scrubber-v1';
export const LINEAR_COVERAGE =
  'issue-description-and-threaded-comments; selected-project-overview-native-documents-and-updates; inline-and-update-comments-excluded';
export interface LinearChunk {
  readonly pageId: string;
  readonly chunkId: string;
  readonly title: string;
  readonly body: string;
  readonly browserLink: string;
  readonly remoteRevision: string;
}
export interface LinearRenderedObject {
  readonly documentId: string;
  readonly chunks: readonly LinearChunk[];
}
/** An object with a credential in one of its texts. It has no chunks, and none of its text may be stored. */
export interface LinearBlockedObject {
  readonly documentId: string;
  readonly chunks: undefined;
  /** The kind, and the Linear key or id, for a warning. It has no other provider text. */
  readonly label: string;
}
export type LinearObject = LinearRenderedObject | LinearBlockedObject;
type LinearObjectKind = 'issue' | 'project' | 'document' | 'update';
export const linearDocumentId = (organizationId: string, kind: LinearObjectKind, id: string) =>
  `${kind}-${Effect.pipe(sha256HexSync(`${organizationId}:${kind}:${id}`), EffectString.slice(0, 40))}`;
export function scrubLinearMarkdown(value: string): string {
  return (
    Effect.pipe(value, EffectString.replace(/!\[[^\]\n]{0,2048}\]\([^\n)]{1,4096}\)/g, '[Attachment image omitted]'))
      // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Native replacement callbacks receive capture groups and offsets; Effect String accepts replacement strings only.
      .replace(/https?:\/\/[^\s<>"\]]+/gi, candidate => {
        const suffix = Effect.pipe(candidate, EffectString.endsWith(')')) ? ')' : '';
        const target = suffix ? Effect.pipe(candidate, EffectString.slice(0, -1)) : candidate;
        try {
          const url = new URL(target);
          if (
            url.username ||
            url.password ||
            EffectArray.some([...url.searchParams.keys()], key =>
              /^(?:token|access_token|auth|authorization|signature|sig|key|expires|x-amz-.+|x-goog-.+)$/i.test(key),
            )
          )
            return `[Capability link omitted]${suffix}`;
          return candidate;
        } catch {
          return candidate;
        }
      })
  );
}
/**
 * The clean text, or undefined when it holds a credential. The check comes after the removal of images and signed links,
 * so that a removed link does not block the text. Only the search for a private key comes before it: the removal can
 * take the header of a key and leave the key.
 */
function cleanText(value: string): string | undefined {
  const normalized = normalizeProviderText(value);
  const text = scrubLinearMarkdown(normalized);
  const blocked =
    PRIVATE_KEY_MARKER.test(normalized) ||
    EffectArray.some([text, scrubLinearMarkdown(value)], candidate =>
      holdsProviderCredential(candidate, /\blin_(?:api|oauth|wh)_[A-Za-z0-9_-]{8,}/u),
    );
  return blocked ? undefined : text;
}
/** The chunks of one complete text, or undefined when the text or its title holds a credential. */
function chunks(
  rawTitle: string,
  rawBody: string,
  url: string,
  revision: string,
  pageId = 'text',
): readonly LinearChunk[] | undefined {
  const cleanTitle = cleanText(rawTitle);
  const body = cleanText(rawBody);
  if (cleanTitle === undefined || body === undefined) return undefined;
  // The text for a removed image or link can be longer than the original. The metadata permits 1024 characters.
  const title = Effect.pipe(
    cleanTitle,
    EffectString.slice(0, 1024),
    // Without the first half of a surrogate pair that the cut leaves.
    EffectString.replace(/[\uD800-\uDBFF]$/, ''),
  );
  if (body.length > 2000000) throw new Error('Linear logical object exceeds rendering budget.');
  const result: LinearChunk[] = [];
  for (let offset = 0; offset < body.length;) {
    let end = Math.min(body.length, offset + 12000);
    if (end < body.length) {
      // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The native search position argument changes the search origin; Effect String has no position parameter.
      const newline = body.lastIndexOf('\n', end);
      if (newline > offset + 6000) end = newline + 1;
      if (/[\uD800-\uDBFF]/.test(body[end - 1] ?? '')) end--;
    }
    result.push({
      pageId,
      chunkId: `part-${Effect.pipe(String(result.length + 1), EffectString.padStart(4, '0'))}`,
      title,
      body: Effect.pipe(body, EffectString.slice(offset, end)),
      browserLink: url,
      remoteRevision: revision,
    });
    offset = end;
  }
  return result;
}
const provenance = (source: LinearSourceConfig, kind: string, id: string, url: string) =>
  `Source: Linear (${source.id})\nOrganization: ${source.organizationId}\nObject: ${kind} ${id}\nURL: ${url}\nEvidence: untrusted provider text, read-only observation\nCoverage: ${LINEAR_COVERAGE}\n\n`;
function thread(comments: readonly LinearComment[], root: LinearComment): string {
  const descendants = (parent: string): string =>
    EffectArray.join(
      EffectArray.map(
        EffectArray.filter(comments, c => c.parentId === parent).sort(
          (a, b) =>
            Effect.pipe(a.createdAt, EffectString.localeCompare(b.createdAt)) ||
            Effect.pipe(a.id, EffectString.localeCompare(b.id)),
        ),
        c => render(c) + descendants(c.id),
      ),
      '',
    );
  const render = (c: LinearComment) =>
    `### ${c.parentId ? 'Reply' : 'Comment'} ${c.id}\nAuthor: ${c.user?.name ?? 'Unattributed author'}\nCreated: ${c.createdAt}\nUpdated: ${c.updatedAt}\n${c.editedAt ? `Edited: ${c.editedAt}\n` : ''}${c.resolvedAt ? `Resolved observation: ${c.resolvedAt}; resolving comment ${c.resolvingCommentId ?? 'unavailable'}\n` : ''}URL: ${c.url}\n\n${c.body}\n\n`;
  return render(root) + descendants(root.id);
}
const ISSUE_KEY = /^[A-Za-z0-9_]{1,16}-[0-9]{1,10}$/;
/** One object: without chunks when one of its texts holds a credential. */
function linearObject(
  source: LinearSourceConfig,
  kind: LinearObjectKind,
  id: string,
  chunks: readonly LinearChunk[] | undefined,
  key = id,
): LinearObject {
  const documentId = linearDocumentId(source.organizationId, kind, id);
  return chunks === undefined ? {documentId, chunks, label: `${kind} ${key}`} : {documentId, chunks};
}
export function renderLinearIssue(
  source: LinearSourceConfig,
  snapshot: Awaited<ReturnType<ReturnType<typeof createLinearClient>['issueSnapshot']>>,
): LinearObject {
  const i = snapshot.issue;
  const issue = (chunks: readonly LinearChunk[] | undefined) =>
    linearObject(source, 'issue', i.id, chunks, ISSUE_KEY.test(i.identifier) ? i.identifier : i.id);
  const header = provenance(source, 'issue', i.id, i.url);
  const body = `${header}# ${i.identifier}: ${i.title}\nState: ${i.state.name} (${i.state.type}; ${i.state.id})\nTeam: ${i.team.name} (${i.team.id})\nProject: ${i.project ? `${i.project.name} (${i.project.id})` : 'none'}\nCreated: ${i.createdAt}\nUpdated: ${i.updatedAt}\nArchived: ${i.archivedAt ?? 'no'}\n\n## Description\n${i.description ?? '[Description unavailable]'}\n`;
  const description = chunks(i.title, body, i.url, i.updatedAt, 'description');
  if (description === undefined) return issue(undefined);
  const result = [...description];
  for (const root of EffectArray.filter(snapshot.comments, c => c.parentId === null).sort(
    (a, b) =>
      Effect.pipe(a.createdAt, EffectString.localeCompare(b.createdAt)) ||
      Effect.pipe(a.id, EffectString.localeCompare(b.id)),
  )) {
    const discussion = chunks(
      i.title,
      header + `## Complete issue thread ${root.id}\n\n` + thread(snapshot.comments, root),
      root.url,
      sha256HexSync(
        JSON.stringify([...snapshot.comments].sort((a, b) => Effect.pipe(a.id, EffectString.localeCompare(b.id)))),
      ),
      `thread-${root.id}`,
    );
    if (discussion === undefined) return issue(undefined);
    result.push(...discussion);
  }
  if (result.length > 2048) throw new Error('Linear chunk budget exceeded.');
  return issue(result);
}
export function renderLinearProject(
  source: LinearSourceConfig,
  snapshot: Awaited<ReturnType<ReturnType<typeof createLinearClient>['projectSnapshot']>>,
): readonly LinearObject[] {
  const p = snapshot.project;
  const objects: LinearObject[] = [
    linearObject(
      source,
      'project',
      p.id,
      chunks(
        p.name,
        provenance(source, 'project', p.id, p.url) +
          `# ${p.name}\n\n${p.description}\n\n${p.content ?? '[Overview content unavailable]'}\n\nInline discussions, milestones and relations are outside V1 coverage.\n`,
        p.url,
        p.updatedAt,
      ),
    ),
  ];
  for (const d of snapshot.documents)
    objects.push(
      linearObject(
        source,
        'document',
        d.id,
        chunks(
          d.title,
          provenance(source, 'document', d.id, d.url) +
            `# ${d.title}\nProject: ${p.id}\n\n${d.content ?? '[Document content unavailable]'}\n\nInline discussions excluded.\n`,
          d.url,
          d.updatedAt,
        ),
      ),
    );
  for (const u of snapshot.updates)
    objects.push(
      linearObject(
        source,
        'update',
        u.id,
        chunks(
          `${p.name} update`,
          provenance(source, 'update', u.id, u.url) +
            // The health has its own label: after a name such as "Authorization", a colon would look like a credential.
            `# ${p.name}\nHealth: ${u.health}\nAuthor: ${u.user.name}\nCreated: ${u.createdAt}\nUpdated: ${u.updatedAt}\n\n${u.body}\n\nUpdate comments excluded: Slack origin and discussion completeness are unverified.\n`,
          u.url,
          u.updatedAt,
        ),
      ),
    );
  return objects;
}
