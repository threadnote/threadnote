import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, Schema, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {JSON_SCHEMA, load} from 'js-yaml';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {TEAM_MEMORY_TOOL_NAMES} from '@threadnote/threadnote/mcp/toolset';
import {
  gitTokenFileAgeSeconds,
  makeTeamMemoryMetrics,
  TEAM_MEMORY_METRIC_LABELS,
  TEAM_MEMORY_REFUSAL_SHARE_NONE,
} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  CurrentTeamMemoryRequestLogEntry,
  recordTeamMemoryToolOutcome,
  type TeamMemoryRequestLogEntry,
  teamMemoryRequestLogLine,
} from '@threadnote/threadnote/team_memory_server/request_log';
import {makeTeamMemoryWriter} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  fakeSharedWrite,
  gitResult,
  makeScriptedShareGit,
  makeTeamMemoryFixture,
  TEAM_MEMORY_IDENTITY_TOOL,
} from '../helpers/team-memory-server.js';

const PRIVATE_MARKER = 'private-project-marker';

const decodeAlertRules = Schema.decodeUnknownSync(
  Schema.Struct({
    groups: Schema.Array(
      Schema.Struct({
        rules: Schema.Array(
          Schema.Struct({
            alert: Schema.String,
            labels: Schema.Record(Schema.String, Schema.String),
          }),
        ),
      }),
    ),
  }),
);

const ALLOWED_VALUES: Readonly<Record<string, (value: string) => boolean>> = {
  le: value => value === '+Inf' || Number.isFinite(Number(value)),
  reason: value => ['cap', 'queue-full', 'share-read-only', 'token-read-only'].includes(value),
  result: value => ['busy', 'deadline', 'error', 'ok'].includes(value),
  route: value => ['health', 'mcp', 'metrics', 'other'].includes(value),
  status_class: value => /^[1-5]xx$/u.test(value),
  tool: value => [...TEAM_MEMORY_TOOL_NAMES, 'other'].includes(value),
};

describe('team memory server metrics', () => {
  effectIt.effect('exposes request, recall and resource metrics with only allowlisted labels', () =>
    Effect.gen(function* () {
      const fixture = yield* makeTeamMemoryFixture();
      yield* fixture.request({path: '/healthz', token: null});
      yield* fixture.request({path: `/mcp?project=${PRIVATE_MARKER}`, token: null});
      yield* fixture.request({path: `/memories/shared/docs/${PRIVATE_MARKER}.md`});
      yield* fixture.initialize();
      yield* fixture.stateless(
        'tools/call',
        {arguments: {}, name: TEAM_MEMORY_IDENTITY_TOOL},
        TEAM_MEMORY_IDENTITY_TOOL,
      );

      const scraped = yield* fixture.request({path: '/metrics'});
      expect(scraped.status).toBe(200);
      expect(scraped.headers.get('content-type')).toContain('text/plain');
      const text = scraped.body;
      for (const name of [
        'threadnote_http_requests_total',
        'threadnote_tool_calls_total',
        'threadnote_tool_call_duration_seconds',
        'threadnote_recall_running',
        'threadnote_recall_queued',
        'threadnote_mcp_sessions',
        'threadnote_process_resident_memory_bytes',
        'threadnote_process_heap_used_bytes',
      ])
        expect(text).toContain(`# TYPE ${name} `);
      expect(text).toContain('threadnote_mcp_sessions 1');
      expect(text).toContain('threadnote_tool_calls_total{result="ok",tool="other"} 1');
      expect(text).not.toContain(PRIVATE_MARKER);
      expect(text).not.toContain('memories/');

      const series = EffectArray.filter(
        EffectString.split('\n')(text),
        line => line.length > 0 && !EffectString.startsWith('#')(line),
      );
      expect(series.length).toBeGreaterThan(0);
      for (const line of series) {
        const labels = /\{(?<labels>[^}]*)\}/u.exec(line)?.groups?.labels;
        if (labels === undefined) continue;
        for (const pair of EffectString.split(',')(labels)) {
          const [name, quoted = ''] = EffectString.split('=')(pair);
          const value = EffectString.slice(1, -1)(quoted);
          expect(TEAM_MEMORY_METRIC_LABELS, line).toContain(name);
          expect(ALLOWED_VALUES[name]?.(value), line).toBe(true);
        }
      }
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the writer exports the age of the configured Git token file from its modification time', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-token-age-'});
      const file = path.join(directory, 'token');
      yield* fs.writeFileString(file, 'example-installation-token\n');
      const modified = Date.parse('2026-12-01T00:00:00.000Z');
      // A number is in seconds, as in Node `utimes`.
      yield* fs.utimes(file, modified / 1000, modified / 1000);
      yield* TestClock.setTime(modified + 600_000);
      const metrics = makeTeamMemoryMetrics();
      const gauges = {recallQueued: 0, recallRunning: 0, sessions: 0};

      const age = yield* gitTokenFileAgeSeconds(file);
      expect(age).toBe(600);
      expect(yield* metrics.scrape({...gauges, gitTokenFileAgeSeconds: age})).toContain(
        'threadnote_git_token_file_age_seconds 600',
      );
      yield* fs.remove(file);
      const missing = yield* gitTokenFileAgeSeconds(file);
      expect(missing).toBe(-1);
      expect(yield* metrics.scrape({...gauges, gitTokenFileAgeSeconds: missing})).toContain(
        'threadnote_git_token_file_age_seconds -1',
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'a scrape exports the token failure, rebase conflict and rate limit counters of each share at 0',
    () =>
      Effect.gen(function* () {
        const text = yield* makeTeamMemoryMetrics().scrape({
          recallQueued: 0,
          recallRunning: 0,
          sessions: 0,
          shares: [{share: 'docs', state: 'healthy', unpushedCommits: 0}],
        });
        expect(text).toContain('threadnote_share_push_token_failures_total{share="docs"} 0');
        expect(text).toContain('threadnote_share_rebase_conflicts_total{share="docs"} 0');
        expect(text).toContain('threadnote_write_rate_limited_total{share="docs"} 0');
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a reader exports its follow-failure counter at 0 before the first failure', () =>
    Effect.gen(function* () {
      const metrics = makeTeamMemoryMetrics();
      const gauges = {recallQueued: 0, recallRunning: 0, sessions: 0};
      expect(yield* metrics.scrape(gauges)).not.toContain('threadnote_reader_follow_failures_total');
      yield* metrics.readerFollowFailuresAtZero;
      expect(yield* metrics.scrape(gauges)).toContain('threadnote_reader_follow_failures_total 0');
      yield* metrics.readerFollowFailure;
      expect(yield* metrics.scrape(gauges)).toContain('threadnote_reader_follow_failures_total 1');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the alert rules name only exported metrics and use the known severities', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Every metric of the registry, after one update of each.
      const metrics = makeTeamMemoryMetrics();
      yield* metrics.httpRequest('mcp', 200);
      yield* metrics.toolCall('recall_context', 'ok', 0.1);
      yield* metrics.recallRejected;
      yield* metrics.recallFallback;
      yield* metrics.sessionExpired;
      yield* metrics.sessionRejected('cap');
      yield* metrics.updateWithoutHash;
      yield* metrics.memoryConflict;
      yield* metrics.sharePush('docs', 'ok');
      yield* metrics.shareTokenFailure('docs');
      yield* metrics.shareRebaseConflict('docs');
      yield* metrics.changeFeedUpload('ok');
      yield* metrics.snapshotPublish('ok');
      yield* metrics.readerFollowFailure;
      const scrape = yield* metrics.scrape({
        gitTokenFileAgeSeconds: 0,
        recallQueued: 0,
        recallRunning: 0,
        sessions: 0,
        shares: [{share: 'docs', state: 'healthy', unpushedCommits: 0}],
      });
      const rulesText = yield* fs.readFileString('deploy/team-memory/alerts.yaml');
      const names = EffectArray.dedupe(
        EffectArray.map(EffectArray.fromIterable(EffectString.matchAll(/threadnote_[a-z_]+/gu)(rulesText)), m => m[0]),
      );
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) expect(scrape, name).toContain(name);
      const document = decodeAlertRules(load(rulesText, {schema: JSON_SCHEMA}));
      for (const rule of EffectArray.flatMap(document.groups, group => group.rules))
        expect(['page', 'ticket', 'notice'], rule.alert).toContain(rule.labels.severity);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('counts purges by outcome and returned purged memories by share, and alerts on the latter', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const metrics = makeTeamMemoryMetrics();
      yield* metrics.purge('success');
      yield* metrics.purge('success');
      yield* metrics.purge('partial');
      yield* metrics.purgeTombstoneHit('docs');
      yield* metrics.writeRefusal('docs', 'share-purging');
      yield* metrics.writeRefusal('docs', 'content-purged');
      const scraped = yield* metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
      expect(scraped).toContain('threadnote_purges_total{result="success"} 2');
      expect(scraped).toContain('threadnote_purges_total{result="partial"} 1');
      expect(scraped).toContain('threadnote_purge_tombstone_hits_total{share="docs"} 1');
      expect(scraped).toContain('reason="share-purging"');
      expect(scraped).toContain('reason="content-purged"');
      expect(yield* fs.readFileString('deploy/team-memory/alerts.yaml')).toContain(
        'expr: sum by (share) (increase(threadnote_purge_tombstone_hits_total[',
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('counts share-read-only and token-read-only refusals by share only', () =>
    Effect.gen(function* () {
      const metrics = makeTeamMemoryMetrics();
      const project = 'private-project';
      const uri = 'threadnote://user/secret/memories/shared/docs/note.md';
      const memoryText = 'The cache evicts entries after ten minutes.';
      yield* metrics.writeRefusal('docs', 'share-read-only');
      yield* metrics.writeRefusal('docs', 'token-read-only');
      yield* metrics.writeRefusal(TEAM_MEMORY_REFUSAL_SHARE_NONE, 'token-read-only');
      const scraped = yield* metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
      const lines = EffectArray.filter(EffectString.split('\n')(scraped), line =>
        EffectString.startsWith('threadnote_write_refusals_total{')(line),
      );
      expect(lines).toHaveLength(3);
      for (const line of lines) {
        const labels = /\{(?<labels>[^}]*)\}/u.exec(line)?.groups?.labels ?? '';
        const names = EffectArray.map(EffectString.split(',')(labels), pair => EffectString.split('=')(pair)[0]);
        expect([...names].sort()).toEqual(['reason', 'share']);
        expect(line).not.toContain(project);
        expect(line).not.toContain(uri);
        expect(line).not.toContain(memoryText);
      }
      expect(scraped).toContain('reason="share-read-only"');
      expect(scraped).toContain('reason="token-read-only"');
      expect(scraped).toContain('share="docs"');
      expect(scraped).toContain(`share="${TEAM_MEMORY_REFUSAL_SHARE_NONE}"`);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('counts a no-writable-share route as share-read-only on _none', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-refusal-'});
      const worktree = path.join(home, 'docs');
      yield* fs.makeDirectory(worktree, {recursive: true});
      const metrics = makeTeamMemoryMetrics();
      const writer = yield* makeTeamMemoryWriter({
        batchWindowMilliseconds: 0,
        git: makeScriptedShareGit(() => Effect.succeed(gitResult())).runner,
        indexUpdate: () => Effect.succeed({state: 'current'}),
        metrics,
        runtime: {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          user: 'metrics-user',
        },
        shares: [{id: 'docs', worktree}],
      });
      const routed = yield* writer.route({
        allowedShares: ['docs'],
        project: 'new-app',
        remoteWrites: {docs: false},
        requestedShare: undefined,
      });
      expect(routed._tag).toBe('rejected');
      const scraped = yield* metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
      expect(scraped).toContain('reason="share-read-only"');
      expect(scraped).toContain(`share="${TEAM_MEMORY_REFUSAL_SHARE_NONE}"`);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('counts a rate-limited durable write by share only, and the request log outcome is busy', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-rate-'});
      const worktree = path.join(home, 'docs');
      yield* fs.makeDirectory(path.join(worktree, 'durable', 'projects', 'demo'), {recursive: true});
      const metrics = makeTeamMemoryMetrics();
      const writer = yield* makeTeamMemoryWriter({
        batchWindowMilliseconds: 0,
        git: makeScriptedShareGit(() => Effect.succeed(gitResult())).runner,
        indexUpdate: () => Effect.succeed({state: 'current'}),
        metrics,
        runtime: {account: 'local', agentContextHome: home, agentId: 'threadnote', user: 'metrics-user'},
        shares: [{id: 'docs', worktree}],
        writeRate: {durableWriteBurst: 1, durableWritesPerMinute: 60},
      });
      const root = 'threadnote://user/metrics-user/memories/shared/docs';
      const entry: TeamMemoryRequestLogEntry = {requestId: 'rate-request'};
      for (const topic of ['first', PRIVATE_MARKER]) {
        const result = yield* writer.writeDurable('docs', undefined, fakeSharedWrite(worktree, topic, root));
        yield* recordTeamMemoryToolOutcome('remember_context', result).pipe(
          Effect.provideService(CurrentTeamMemoryRequestLogEntry, entry),
        );
      }
      const line = teamMemoryRequestLogLine({endedAt: 1, entry, headers: {}, role: 'all', startedAt: 0, status: 200});
      expect(JSON.parse(line)).toMatchObject({outcome: 'busy', tool: 'remember_context'});
      expect(line).not.toContain(PRIVATE_MARKER);
      const scraped = yield* metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
      expect(scraped).toContain('threadnote_write_rate_limited_total{share="docs"} 1');
      expect(scraped).not.toContain(PRIVATE_MARKER);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
