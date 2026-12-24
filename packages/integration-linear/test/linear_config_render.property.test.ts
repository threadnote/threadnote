import {Array as EffectArray} from 'effect';
import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {upsertLinearSource} from '../src/config.js';
import {linearConfigurationFingerprint, linearSourceCodec, validateLinearSourceConfig} from '../src/config.js';
import {makeSourceConfigurationRegistry} from '@threadnote/integration-runtime/config';
import {linearDocumentId, renderLinearIssue, renderLinearProject, scrubLinearMarkdown} from '../src/render.js';
import {linearIssueInScope} from '../src/client.js';
import {comment, document, issue, project, source, update, uuid} from './fixtures.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const registry = makeSourceConfigurationRegistry({sources: [linearSourceCodec], projections: []});
const parseSourceConfiguration = registry.parse;
const renderSourceConfiguration = registry.render;
const sourceConfigurationFingerprint = linearConfigurationFingerprint;
describe('Linear configuration and rendering invariants', () => {
  it('round-trips version 2 and keeps version 1 Obsidian compatibility', () => {
    expect(parseSourceConfiguration('version: 1\nsources: []\nprojections: []')).toEqual({
      version: 1,
      sources: [],
      projections: [],
    });
    const config = upsertLinearSource({version: 1, sources: [], projections: []}, source);
    expect(parseSourceConfiguration(renderSourceConfiguration(config))).toEqual(config);
    expect(() => parseSourceConfiguration(renderSourceConfiguration({...config, version: 1}))).toThrow();
  });
  it('rejects missing selections, duplicates and projectless bindings', () => {
    for (const delta of [
      {teamIds: []},
      {issueIds: [], projectIds: []},
      {teamIds: [uuid(3), uuid(3)]},
      {organizationId: 'org-name'},
      {project: null},
    ])
      // @ts-expect-error -- Runtime validation must reject each deliberately malformed selection shape.
      expect(() => validateLinearSourceConfig({...source, ...delta})).toThrow();
  });
  it('fingerprints are independent of selection order and change whenever permission scope changes', () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.integer({min: 10, max: 100}), {minLength: 1, maxLength: 20}), values => {
        const ids = EffectArray.map(values, uuid);
        const selected = {...source, issueIds: ids};
        expect(sourceConfigurationFingerprint(selected)).toBe(
          sourceConfigurationFingerprint({...selected, issueIds: [...ids].reverse()}),
        );
        expect(sourceConfigurationFingerprint(selected)).not.toBe(
          sourceConfigurationFingerprint({...selected, principalId: uuid(900)}),
        );
      }),
      {numRuns: 40},
    );
  });
  it('identity is stable across title changes and isolated by organization and object kind', () => {
    fc.assert(
      fc.property(fc.uuid(), id => {
        const rendered = renderLinearIssue(source, {issue: {...issue, id}, comments: []});
        const renamed = renderLinearIssue(source, {issue: {...issue, id, title: 'Changed title'}, comments: []});
        expect(rendered.documentId).toBe(renamed.documentId);
        expect(linearDocumentId(source.organizationId, 'issue', id)).not.toBe(linearDocumentId(uuid(999), 'issue', id));
        expect(linearDocumentId(source.organizationId, 'issue', id)).not.toBe(
          linearDocumentId(source.organizationId, 'document', id),
        );
      }),
      {numRuns: 40},
    );
  });
  it('renders comments deterministically under enumeration permutations without mutating inputs', () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.integer({min: 100, max: 500}), {maxLength: 20}), values => {
        const comments = EffectArray.map(values, n => {
          const {children: _, ...c} = comment(n);
          return c;
        });
        const before = JSON.stringify(comments);
        expect(renderLinearIssue(source, {issue, comments})).toEqual(
          renderLinearIssue(source, {issue, comments: [...comments].reverse()}),
        );
        expect(JSON.stringify(comments)).toBe(before);
      }),
      {numRuns: 40},
    );
  });
  it('team allowlists intersect selection and never expand through visible project membership', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (teamAllowed, selected) => {
        const config = {...source, issueIds: selected ? [issue.id] : [], projectIds: [uuid(100)]};
        const item = {...issue, team: teamAllowed ? issue.team : {id: uuid(999), name: 'Outside'}};
        expect(linearIssueInScope(config, item)).toBe(teamAllowed && selected);
      }),
      {numRuns: 20},
    );
  });
  it.each(['lin_api_madeup00', 'lin_oauth_madeup00', 'lin_wh_madeup00'])(
    'blocks the whole issue when one text holds %s',
    text => {
      const {children: _, ...reply} = comment(101, uuid(100));
      const {children: __, ...root} = comment(100);
      const comments = [root, reply];
      const blocked = {
        documentId: linearDocumentId(source.organizationId, 'issue', issue.id),
        chunks: undefined,
        label: 'issue TEST-1',
      };
      expect(renderLinearIssue(source, {issue: {...issue, title: text}, comments})).toEqual(blocked);
      expect(renderLinearIssue(source, {issue: {...issue, description: text}, comments})).toEqual(blocked);
      expect(renderLinearIssue(source, {issue, comments: [root, {...reply, body: text}]})).toEqual(blocked);
    },
  );
  it('blocks a private key when its header is in an image that is removed', () => {
    for (const header of ['-----BEGIN PRIVATE KEY-----', '-----BEGIN PRI\u0000VATE KEY-----']) {
      const description = `![${header}](https://example.com/a)\nmade-up`;
      expect(renderLinearIssue(source, {issue: {...issue, description}, comments: []}).chunks).toBeUndefined();
    }
  });
  it.each([
    ['ABC_1-23', 'ABC_1-23'],
    ['made-up title', issue.id],
    [`${Effect.pipe('A', EffectString.repeat(40))}-1`, issue.id],
  ])('names a blocked issue with the identifier %j as %s', (identifier, name) => {
    const rendered = renderLinearIssue(source, {
      issue: {...issue, identifier, description: 'password: made-up'},
      comments: [],
    });
    expect(rendered).toMatchObject({chunks: undefined, label: `issue ${name}`});
  });
  it.each(['name\u000clin_api_madeup00', 'lin_api_\u000cmadeup00'])(
    'blocks a key with a control character in %j',
    text => {
      const {chunks} = renderLinearIssue(source, {issue: {...issue, description: text}, comments: []});
      expect(chunks).toBeUndefined();
    },
  );
  it('cuts a title at the character limit of the metadata and not in a surrogate pair', () => {
    const title = (value: string) =>
      renderLinearIssue(source, {issue: {...issue, title: value}, comments: []}).chunks?.[0].title;
    const long = Effect.pipe('é', EffectString.repeat(1024));
    expect(title(long)).toBe(long);
    const pairs = Effect.pipe('😀', EffectString.repeat(511));
    expect(title(`a${pairs}😀`)).toBe(`a${pairs}`);
  });
  it('keeps a title in the metadata limit when the removal of images makes it longer', () => {
    const title = Effect.pipe('![](a)', EffectString.repeat(42));
    const {chunks} = renderLinearIssue(source, {issue: {...issue, title}, comments: []});
    expect(chunks?.[0].title.length).toBeLessThanOrEqual(1024);
    expect(chunks?.[0].title).toContain('[Attachment image omitted]');
  });
  it('blocks one project document and keeps the project, the other document and the update', () => {
    const objects = renderLinearProject(source, {
      // A project name must not become an assignment in the text that the renderer adds.
      project: {...project, name: 'Authorization'},
      documents: [{...document(70), content: 'api_key = made-up'}, document(71)],
      updates: [update(80)],
    });
    expect(EffectArray.map(objects, object => object.chunks !== undefined)).toEqual([true, false, true, true]);
    expect(objects[1]).toMatchObject({label: `document ${uuid(70)}`});
    expect(objects[2].chunks?.[0].body).toContain('document needle');
  });
  it('keeps normal text and does not block an issue for a link that it removes', () => {
    const description =
      'Rotate the API key.\n\tThe password field is empty — see `token` in https://x.com/home/abc or /Users/made-up/a.txt.';
    const link = 'https://uploads.linear.app/file?token=lin_api_madeup00';
    const {chunks} = renderLinearIssue(source, {
      issue: {...issue, title: `Password reset ${link}`, description: `${description}\n${link}`},
      comments: [],
    });
    expect(chunks?.[0].title).toBe('Password reset [Capability link omitted]');
    expect(chunks?.[0].body).toContain(`## Description\n${description}\n[Capability link omitted]\n`);
  });
  it('omits attachment images and signed capability links while keeping ordinary references', () => {
    const input =
      '![diagram](https://uploads.linear.app/image.png) [download](https://uploads.linear.app/file?X-Amz-Signature=secret) https://linear.app/workspace/issue/T-1';
    const result = scrubLinearMarkdown(input);
    expect(result).not.toContain('secret');
    expect(result).not.toContain('image.png');
    expect(result).toContain('Capability link omitted');
    expect(result).toContain('https://linear.app/workspace/issue/T-1');
    expect(scrubLinearMarkdown(result)).toBe(result);
  });
  it.each(['HTTPS', 'HtTpS', 'HTTP', 'hTtP'])('scrubs signed capability links with scheme %s', scheme => {
    const url = `${scheme}://uploads.linear.app/file?X-Amz-Signature=synthetic-capability`;
    for (const input of [`[download](${url})`, `[download][file]\n\n[file]: ${url}`, `<${url}>`]) {
      const rendered = scrubLinearMarkdown(input);
      expect(rendered).not.toContain('synthetic-capability');
      expect(rendered).toContain('Capability link omitted');
      expect(scrubLinearMarkdown(rendered)).toBe(rendered);
    }
  });
});
