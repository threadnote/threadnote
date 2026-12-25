import {fcProp} from '@threadnote/testing/fast-check-property';
import {describe, expect, it} from '@effect/vitest';
import * as FC from 'fast-check';
import {Cause, Effect, Exit, FileSystem, Path} from 'effect';
import {applyPublicationScrubber} from '@threadnote/platform/scrubber';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {runSharePublish} from '@threadnote/threadnote/effect/share';
import {runSharePublishTool} from '@threadnote/threadnote/mcp/server/share';
import {
  publicationBlocker,
  sharePublicationLinkLines,
  sharePublishEligibilityError,
} from '@threadnote/threadnote/share/publish_policy';
import type {ShareRuntime} from '@threadnote/threadnote/types';
import {runCommand} from '@threadnote/threadnote/utils';
import {encodeAuthoringArtifact} from '../../src/workflow_automation/authoring_artifacts.js';
import {formatMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {provideTestLayer} from '../helpers/effect-layer.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const config: ShareRuntime = {
  account: 'local',
  agentContextHome: '/tmp/threadnote-share-policy',
  agentId: 'threadnote',
  user: 'tester',
};

function content(kind: string, status = 'active'): string {
  return `MEMORY\nkind: ${kind}\nstatus: ${status}\nproject: foo\ntopic: bar\n\nBody\n`;
}

describe('share publication links', () => {
  const uri = 'threadnote://user/tester/memories/shared/web/durable/projects/foo/bar.md';

  it('gives the link for teammates and names the addresses that they cannot open', () => {
    const personal = 'threadnote://user/tester/memories/durable/projects/foo/private.md';
    const text = `MEMORY\nkind: durable\nstatus: active\nproject: foo\ntopic: bar\nmemory_id: tn_example\n\nSee ${uri}, then ${personal}, and ${personal}.\n`;
    expect(sharePublicationLinkLines(uri, text)).toEqual([
      'Link for teammates: threadnote://memory/tn_example',
      `Warning: teammates cannot open these personal addresses in the text: ${personal}`,
    ]);
    expect(sharePublicationLinkLines(uri, content('durable'))).toEqual([]);
  });
});

describe('share publication eligibility', () => {
  it('accepts an active personal durable memory', () => {
    expect(
      sharePublishEligibilityError(
        config,
        'threadnote://user/tester/memories/durable/projects/foo/bar.md',
        content('durable'),
      ),
    ).toBeUndefined();
  });

  it('refuses workflow-owned artifacts but publishes a memory that quotes the authoring marker', () => {
    const uri = 'threadnote://user/tester/memories/durable/projects/foo/bar.md';
    const stored = (body: string, metadata: Partial<MemoryMetadata> = {}) =>
      formatMemoryDocument(
        'MEMORY',
        {
          kind: 'durable',
          status: 'active',
          project: 'foo',
          topic: 'bar',
          sourceAgentClient: 'codex',
          timestamp: '2026-11-25T00:00:00.000Z',
          ...metadata,
        },
        body,
      );
    const artifact = encodeAuthoringArtifact('Plan', 'Plan data.', {format: 'threadnote-native-authoring-context'});
    expect(sharePublishEligibilityError(config, uri, stored(artifact))).toContain(
      'workflow_task_author command: share',
    );
    expect(
      sharePublishEligibilityError(
        config,
        uri,
        stored('Body', {
          topic: 'workflow-feature-review',
          sourceAgentClient: 'threadnote',
          sourceSessionId: 'native-v1-task-1',
        }),
      ),
    ).toContain('a workflow run owns this artifact');
    expect(
      sharePublishEligibilityError(config, uri, stored(artifact + '\nA later note explains the marker above.\n')),
    ).toBeUndefined();
    expect(sharePublishEligibilityError(config, uri, stored('Body', {topic: 'workflow-notes'}))).toBeUndefined();
    expect(
      sharePublishEligibilityError(
        config,
        uri,
        stored('A note quotes the marker:\n<!-- threadnote-authoring:v1 {"kind":"plan"} -->\nMore text.\n<!-- end -->'),
      ),
    ).toBeUndefined();
  });

  it('rejects a handoff even when its content claims to be durable', () => {
    expect(
      sharePublishEligibilityError(
        config,
        'threadnote://user/tester/memories/handoffs/active/foo/bar.md',
        content('durable'),
      ),
    ).toContain('only active personal durable memories');
  });

  it.effect('refuses CLI and MCP publication previews of a personal handoff', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-share-eligible-'});
        const uri = 'threadnote://user/tester/memories/handoffs/active/foo/bar.md';
        const sourcePath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'handoffs',
          'active',
          'foo',
          'bar.md',
        );
        const worktree = path.join(home, 'share', 'worktrees', 'default');
        yield* fs.makeDirectory(path.dirname(sourcePath), {recursive: true});
        yield* fs.makeDirectory(worktree, {recursive: true});
        yield* runCommand('git', ['init', '--quiet', worktree]);
        yield* fs.writeFileString(
          sourcePath,
          'HANDOFF\nkind: handoff\nstatus: active\nproject: foo\ntopic: bar\n\nBody\n',
        );
        yield* fs.writeFileString(
          path.join(home, 'share', 'teams.json'),
          `${JSON.stringify({
            defaultTeam: 'default',
            teams: {
              default: {
                addedAt: '2026-09-14T00:00:00.000Z',
                gitdir: path.join(home, 'team.gitdir'),
                name: 'default',
                remote: 'git@example.com:team/memories.git',
                worktree,
              },
            },
            version: 1,
          })}\n`,
        );
        const result = yield* Effect.exit(runSharePublish({...config, agentContextHome: home}, uri, {preview: true}));
        expect(Exit.isFailure(result) ? Cause.pretty(result.cause) : '').toContain(
          'only active personal durable memories',
        );
        const mcpResult = yield* runSharePublishTool(
          {...config, agentContextHome: home, manifestPath: path.join(home, 'seed-manifest.yaml')},
          uri,
          {preview: true},
        );
        expect(mcpResult.isError).toBe(true);
        expect(mcpResult.content[0]).toMatchObject({
          type: 'text',
          text: expect.stringContaining('only active personal durable memories'),
        });
        expect(yield* fs.exists(sourcePath)).toBe(true);
        expect(yield* fs.exists(path.join(worktree, 'handoffs', 'active', 'foo', 'bar.md'))).toBe(false);

        const durablePath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'durable',
          'projects',
          'foo',
          'bar.md',
        );
        yield* fs.makeDirectory(path.dirname(durablePath), {recursive: true});
        yield* fs.writeFileString(durablePath, content('durable'));
        const legacyUri = 'viking://user/tester/memories/durable/projects/foo/bar.md';
        const legacyPreview = yield* Effect.exit(
          runSharePublish({...config, agentContextHome: home}, legacyUri, {preview: true}),
        );
        expect(Exit.isSuccess(legacyPreview)).toBe(true);
        const dryRun = yield* Effect.exit(
          runSharePublish({...config, agentContextHome: home}, legacyUri, {dryRun: true}),
        );
        expect(Exit.isSuccess(dryRun)).toBe(true);

        const toolConfig = {...config, agentContextHome: home, manifestPath: path.join(home, 'seed-manifest.yaml')};
        const durableUri = 'threadnote://user/tester/memories/durable/projects/foo/bar.md';
        yield* fs.writeFileString(durablePath, `${content('durable')}password: k9*Rv2(Tq8\n`);
        const refusal = yield* Effect.exit(runSharePublish(toolConfig, durableUri, {redact: true}));
        const answers = [
          Exit.isFailure(refusal) ? Cause.pretty(refusal.cause) : '',
          JSON.stringify(yield* runSharePublishTool(toolConfig, durableUri, {redact: true})),
          JSON.stringify(yield* runSharePublishTool(toolConfig, durableUri, {preview: true})),
        ];
        for (const answer of answers) {
          expect(answer).toContain('line 2 of the note text');
          expect(answer).not.toMatch(/k9|Rv2|Tq8/);
        }
        expect(yield* fs.exists(durablePath)).toBe(true);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it('rejects anchors while accepting canonicalized legacy aliases', () => {
    const uri = 'threadnote://user/tester/memories/durable/projects/foo/bar.md';
    expect(
      sharePublishEligibilityError(
        config,
        Effect2.pipe(uri, EffectString.replace('threadnote://', 'viking://')),
        content('durable'),
      ),
    ).toBeUndefined();
    expect(sharePublishEligibilityError(config, `${uri}#x.md`, content('durable'))).toContain(
      'only active personal durable memories',
    );
  });

  fcProp(
    it,
    'accepts exactly the active durable lifecycle path and document kind',
    {
      pathKind: FC.constantFrom('durable/projects', 'handoffs/active', 'preferences', 'incidents/active'),
      documentKind: FC.constantFrom('durable', 'handoff', 'preference', 'incident', 'smoke'),
      status: FC.constantFrom('active', 'archived', 'expired', 'superseded'),
    },
    ({pathKind, documentKind, status}) => {
      const uri = `threadnote://user/tester/memories/${pathKind}/foo/bar.md`;
      const eligible = sharePublishEligibilityError(config, uri, content(documentKind, status)) === undefined;
      expect(eligible).toBe(pathKind === 'durable/projects' && documentKind === 'durable' && status === 'active');
    },
  );
});

describe('the reason of a stopped publish', () => {
  const header = 'MEMORY\nkind: durable\nproject: demo\ntopic: login';
  const reason = (content: string, redact = false) =>
    publicationBlocker(content, applyPublicationScrubber(content, {redact}), '--redact');

  it.each([
    ['a known token', 'One\n\nglpat-' + 'abcdefghij1234567890', 3],
    ['a password', 'One\npassword: abc12345', 2],
    ['a password with special characters', 'One\npassword: k9*Rv2(Tq8', 2],
    ['a password below its name', 'One\nPassword:\n\nabc12345', 4],
    ['a password in a table', 'One\n\n| User | Password |\n|---|---|\n| a | none |\n| b | abc12345 |', 6],
    ['a password after a replaced path', '/Users/made-up/a\n/Users/made-up/b\npassword: k9*Rv2(Tq8', 3],
  ])('names the line of %s, and neither the value nor the option for paths', (_name, text, line) => {
    const message = reason(`${header}\n\n${text}`, true);
    expect(message).toContain(`line ${line} of the note text`);
    expect(message).not.toMatch(/--redact|abc12345|k9|glpat/);
  });

  it('names the option for a local path', () => {
    const message = reason(`${header}\n\nOne\nsee /Users/made-up/a`);
    expect(message).toContain('line 2 of the note text');
    expect(message).toContain('--redact');
    expect(message).not.toContain('made-up');
  });

  it('names the header, and counts the same after a blank first line', () => {
    expect(reason(`${header} password=abc12345\n\nOne`)).toContain('the header of the note');
    expect(reason(`\n${header}\n\npassword=abc12345`)).toContain('line 1 of the note text');
  });
});
