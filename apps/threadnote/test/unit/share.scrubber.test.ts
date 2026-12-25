import {Array as EffectArray, Option as EffectOption} from 'effect';
import {fcProp} from '@threadnote/testing/fast-check-property';
import {describe, expect, it} from '@effect/vitest';
import * as FC from 'fast-check';
import {MEMORY_RELATION_TYPES} from '@threadnote/memory/document';
import {
  credentialScrubberBlocker,
  detectSecretMatches,
  redactCredentialText,
  redactSensitiveText,
  scrubberBlocker,
} from '@threadnote/platform/scrubber';
import {
  applyPublicationScrubber,
  applyScrubber,
  setMemoryVisibility,
  stripPersonalProvenance,
  stripPersonalProvenanceForSharedPublication,
} from '@threadnote/threadnote/share/index';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

function fixture(...parts: readonly string[]): string {
  return EffectArray.join(parts, '');
}

describe('applyScrubber', () => {
  it('returns cleaned=content with no redactions when no patterns match', () => {
    const input = 'plain prose with no secrets';
    const result = applyScrubber(input, {redact: false});
    expect(result.blocker).toBeUndefined();
    expect(result.cleaned).toBe(input);
    expect(result.redactions).toEqual([]);
  });

  it('blocks PEM private keys regardless of redact mode', () => {
    const input = 'before\n-----BEGIN RSA PRIVATE KEY-----\npayload\n';
    expect(applyScrubber(input, {redact: false}).blocker).toBe('private key');
    expect(applyScrubber(input, {redact: true}).blocker).toBe('private key');
  });

  it('blocks a PGP private key block and keeps other PGP blocks', () => {
    const block = (name: string) => `before\n-----BEGIN PGP ${name}-----\n\nmade-up\n-----END PGP ${name}-----\n`;
    for (const redact of [false, true]) {
      expect(applyScrubber(block('PRIVATE KEY BLOCK'), {redact}).blocker).toBe('private key');
      for (const text of [block('PUBLIC KEY BLOCK'), block('MESSAGE')]) {
        expect(applyScrubber(text, {redact})).toEqual({cleaned: text, redactions: []});
      }
    }
  });

  it('blocks common API tokens, cloud tokens, webhooks, auth headers, and credential URIs', () => {
    const samples: ReadonlyArray<{name: string; value: string}> = [
      {name: 'API key (sk-...)', value: fixture('sk-', 'abcdefghijklmnopqr1234')},
      {name: 'GitHub token', value: fixture('ghp_', 'abcdefghijklmnopqrst')},
      {name: 'GitHub fine-grained PAT', value: fixture('github_pat_', 'abcdefghijklmnopqrstuv')},
      {name: 'GitLab PAT', value: fixture('glpat-', 'abcdefghijklmnopqrst')},
      {name: 'AWS access key', value: fixture('AKIA', 'ABCDEFGHIJKLMNOP')},
      {name: 'AWS access key', value: fixture('ASIA', 'ABCDEFGHIJKLMNOP')},
      {
        name: 'AWS secret access key',
        value: fixture('aws_secret_access_key=', 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN'),
      },
      {name: 'AWS session token', value: fixture('aws_session_token=', 'abcdefghijklmnopqrstuvwxyz0123456789ABCD')},
      {name: 'npm token', value: fixture('npm_', 'abcdefghijklmnopqrstuvwxyz0123456789')},
      {name: 'PyPI token', value: fixture('pypi-', Effect.pipe('AgEIcHlwaS', EffectString.repeat(5)))},
      {name: 'Hugging Face token', value: fixture('hf_', 'abcdefghijklmnopqrstuvwxyzABCDEFGH')},
      {name: 'DigitalOcean token', value: fixture('dop_v1_', Effect.pipe('01234567', EffectString.repeat(8)))},
      {name: 'Linear token', value: fixture('lin_api_', 'abcdefghijklmnopqrstuvwxyz0123456789ABCD')},
      {name: 'Google API key', value: fixture('AIza', 'abcdefghijklmnopqrstuvwxyz123456789')},
      {name: 'Google OAuth token', value: fixture('ya29.', 'abcdefghijklmnopqrstuvwxyz123456789')},
      {name: 'Stripe key', value: fixture('sk_', 'live_', 'abcdefghijklmnopqrstuvwxyz')},
      {name: 'Stripe webhook secret', value: fixture('whsec_', 'abcdefghijklmnopqrstuvwxyz')},
      {name: 'Discord token', value: fixture('mfa.', 'abcdefghijklmnopqrstuvwxyz123456789')},
      {
        name: 'Discord webhook',
        value: fixture('https://discord.com/api/webhooks/123456789/', 'abcdefghijklmnopqrstuvwxyz'),
      },
      {name: 'Slack token', value: fixture('xoxb-', '12345-', 'abcdefghijklmnopqr')},
      {name: 'Slack token', value: fixture('xapp-', '1-ABCDEF-2-', 'abcdef123456')},
      {
        name: 'Slack webhook',
        value: fixture('https://hooks.slack.com/services/T00000000/B00000000/', 'abcdefghijklmnop'),
      },
      {name: 'bearer token', value: fixture('Bearer ', 'abcdefghijklmnopqrst')},
      {name: 'basic auth header', value: fixture('Basic ', 'QWxhZGRpbjpvcGVuIHNlc2FtZQ==')},
      {name: 'URL password', value: fixture('postgres://user:', 'password@db.example.com:5432/app')},
      {name: 'URL password', value: fixture('https://user:', 'password@example.com/path')},
      {
        name: 'JWT',
        value: fixture('eyJhbGciOiJIUzI1NiJ9.', 'eyJzdWIiOiIxMjMifQ.', 'abcdefghijklmnopqrst'),
      },
    ];
    for (const sample of samples) {
      const result = applyScrubber(`prefix ${sample.value} suffix`, {redact: false});
      expect(result.blocker, `${sample.name} should block`).toBe(sample.name);
    }
  });

  it('redacts macOS home paths only when redact is true', () => {
    const input = 'see /Users/jane/secrets in the log';
    const blocked = applyScrubber(input, {redact: false});
    expect(blocked.blocker).toBe('macOS home path');
    expect(blocked.cleaned).toBe(input);

    const redacted = applyScrubber(input, {redact: true});
    expect(redacted.blocker).toBeUndefined();
    expect(redacted.cleaned).toBe('see <local-path> in the log');
    expect(
      EffectOption.getOrUndefined(EffectArray.findFirst(redacted.redactions, r => r.name === 'macOS home path'))?.count,
    ).toBe(1);
  });

  it.each([
    ['Cursor workspace path', '/workspace/threadnote/src/main.ts'],
    ['Cursor workspace path', '/workspaces/threadnote/src/main.ts'],
    ['temporary path', '/tmp/cursor-agent/output.json'],
    ['temporary path', '/private/tmp/cursor-agent/output.json'],
    ['Windows absolute path', 'C:\\Users\\jane\\work\\secret.txt'],
    ['Windows absolute path', 'D:/agent/work/output.txt'],
    ['Windows absolute path', '/c/Users/jane/work/secret.txt'],
    ['Windows absolute path', '\\\\wsl.localhost\\Ubuntu\\home\\jane\\work.txt'],
    ['WSL mounted drive path', '/mnt/c/Users/jane/work/secret.txt'],
  ])('blocks %s without returning the matched path', (name, path) => {
    const result = applyScrubber(`Local evidence: ${path}`, {redact: false});
    expect(result.blocker).toBe(name);
    expect(result.cleaned).toContain(path);
    const redacted = applyScrubber(`Local evidence: ${path}`, {redact: true});
    expect(redacted.blocker).toBeUndefined();
    expect(redacted.cleaned).not.toContain(path);
  });

  it('does not confuse an ordinary one-letter POSIX directory with a Git-Bash drive', () => {
    expect(applyScrubber('module /a/project/readme.md', {redact: false}).blocker).toBeUndefined();
  });

  it('supports deployment policy hooks without mutating the baseline pattern catalog', () => {
    const result = applyScrubber('Customer marker CUST-123456', {
      additionalPatterns: [{name: 'customer marker', regex: /\bCUST-\d{6}\b/u}],
      redact: false,
    });
    expect(result.blocker).toBe('customer marker');
    expect(applyScrubber('Customer marker CUST-123456', {redact: false}).blocker).toBeUndefined();
  });

  it('evaluates stateful deployment regexes deterministically across calls', () => {
    const policy = [{name: 'customer marker', regex: /\bCUST-\d{6}\b/gu}];
    expect(applyScrubber('CUST-123456', {additionalPatterns: policy, redact: false}).blocker).toBe('customer marker');
    expect(applyScrubber('CUST-123456', {additionalPatterns: policy, redact: false}).blocker).toBe('customer marker');
  });

  it('still redacts a macOS home embedded in a file URL', () => {
    expect(applyScrubber('open file:///Users/jane/work', {redact: true}).cleaned).toBe('open file://<local-path>');
  });

  it('redacts linux home paths when preceded by a word boundary', () => {
    const input = 'cd/home/bob/work then done';
    const redacted = applyScrubber(input, {redact: true});
    expect(redacted.cleaned).toBe('cd<local-path> then done');
  });

  it('keeps a web address with /home/ in its path', () => {
    const text = 'see https://docs.example.com/v2/home/start and http://localhost:3000/home/';
    expect(applyScrubber(text, {redact: true})).toEqual({cleaned: text, redactions: []});
    for (const path of ['file:///home/bob/a', 'https://example.com/?file=/home/bob/a', 'PATH=/usr/bin:/home/bob/bin'])
      expect(applyScrubber(path, {redact: false}).blocker).toBe('linux home path');
  });

  it('counts multiple matches per pattern when redacting', () => {
    const input = 'a /Users/a/x b /Users/b/y c /Users/c/z d';
    const result = applyScrubber(input, {redact: true});
    const macHits = EffectOption.getOrUndefined(
      EffectArray.findFirst(result.redactions, r => r.name === 'macOS home path'),
    );
    expect(macHits?.count).toBe(3);
    expect(result.cleaned).toBe('a <local-path> b <local-path> c <local-path> d');
  });

  it('redacting soft-leaks does not silence a credential pattern in the same input', () => {
    const input = fixture('home /Users/jane/secrets and key sk-', 'abcdefghijklmnopqr1234');
    const result = applyScrubber(input, {redact: true});
    expect(result.blocker).toBe('API key (sk-...)');
    expect(result.cleaned).toBe(input);
  });
});

describe('applyPublicationScrubber', () => {
  const digits = Effect.pipe('ab12', EffectString.repeat(8));

  it.each([
    'password: hunter2hunter',
    'passwd=abc/12345+==',
    'DB_PASSWORD="abc12345"',
    '{"password":"abc12345x"}',
    String.raw`{\"password\": \"abc12345x\"}`,
    '**Password**: `Winter2026!`',
    '**Password:** `Winter2026!`',
    '- __API key:__ q8f7a9d8f7',
    '| password | Winter2026! |',
    '| Admin | **Password:** | `Winter2026!` |',
    '**Access key:** q8f7a9d8f7',
    'client_secret: q8f7a9d8f7',
    'password: Winter$2026',
    'VAULT_TOKEN=hvs.abcdefghijklmnop12345678',
    `api_key = ${digits}`,
    `NPM_TOKEN=${digits}`,
    `accessToken: '${digits}'`,
    `secret: ${Effect.pipe(digits, EffectString.repeat(20))}`,
    'password: abc12345<br>',
    'password: k9*Rv2(Tq8!zW',
    'password: aB3dE5;fG7hJ9',
    'password: P@s<Zq7Kw9Rt4>!',
    'password: k9Rv2(Tq8)!zW',
    '"password": "k9{Rv2}Tq8!zW"',
    '{"password":"k9]Rv2,Tq8","port":5432}',
    'password=k9*Rv2Tq8;Database=x',
    'password := "k9*Rv2(Tq8"',
    'DB_PASS=abc12345',
    'DB_PASS: k9*Rv2(Tq8',
    'user pass: k9#(Rv2Tq8',
    'dbPass: k9*Rv2(Tq8',
    'pwd: abc12345',
    'password1: abc12345',
    'passcode: abc12345',
    `'password' => 'k9*Rv2(Tq8'`,
    '**Password (staging):** abc12345',
    'password for db: abc12345',
    'Password:\nabc12345',
    'Password:\n\n- `k9*Rv2(Tq8`',
    'password: |\n  k9*Rv2(Tq8',
    'Password:\n```\nk9*Rv2(Tq8\n```',
    '| password | k9*Rv2(Tq8 |',
    '|password|k9*Rv2(Tq8|',
    '+----+----------+\n| id | password |\n+----+----------+\n|  1 | abc12345 |\n+----+----------+',
    'password: k9Rv2(Tq8zW, user: admin',
    'const password: string = "k9*Rv2(Tq8"',
    '| Host | Password |\n|---|---|\n| a |\n| b | abc12345 |',
    'Secret access key:\nabC/dEfG1234hIjK5678',
    '| Service | User | Password |\n|---|---|---|\n| cache | none | |\n| db | admin | `abc12345` |',
    '> DB password (prod) | Host\n> :---: | ---\n> k9*Rv2(Tq8 | db1',
    ' id | password\n----+----------\n 1  | abc12345',
    'mysql -u root -pabc12345 app',
    "curl -s -u 'admin:k9*Rv2(Tq8' https://example.com",
    'docker login --password abc12345',
  ])('blocks %s', text => {
    expect(applyPublicationScrubber(text, {redact: false}).blocker).toBe('password, secret, key or token value');
  });

  it('blocks a value with redaction too, and does not stop the read of a file or note that has it', () => {
    const text = 'password: sprint2024x';
    expect(applyPublicationScrubber(text, {redact: true}).blocker).toBe('password, secret, key or token value');
    expect(applyScrubber(text, {redact: true}).blocker).toBeUndefined();
  });

  it.each([
    'password: required',
    'cat secret | sha256sum',
    "grep 'password=' config/app2.yml",
    'Private key: ~/.ssh/id_ed25519',
    'password|passwd|oauth2',
    "type Login = 'password' | 'oauth2-login'",
    'password = process.env.DB_PASSWORD1',
    'password = hash256(value1)',
    'secret: <value1234>',
    'secret: ./config/secret1.yaml',
    'password: ${DB_PASSWORD_1}',
    'secret: Uint8Array',
    'secret: sha256:abcdef0123456789',
    'secret: [REDACTED]',
    'api_key: $API_KEY_123',
    'API_KEY=your-api-key-123',
    'password_hash: abc123456789',
    'max_tokens: 100000',
    'token: threadnote://memory/tn_6c41d4b502138a9178e',
    'the token: tn_06c41d4b5021',
    'password: <your-password-1>',
    'password: <b>required1</b>',
    'password: $DB_PASSWORD1',
    'password: "$(op read op://vault1/item2)"',
    'password: {{ vault_pass1 }}',
    'password: ab12****',
    'password: z.string().min(8).max(64),',
    'password: Schema.String.pipe(Schema.minLength(8))',
    'password=getPassword1()',
    'password: hash2(password, 10),',
    'const apiKey = Config2.pipe(env[API_KEY_1], value =>',
    'path: "/healthz", token: null})).status).toBe(200);',
    'password=args[0].value',
    'password: Array<Uint8Array>',
    'password: {minLength:8,max:64}',
    'password: /^[a-z0-9]{8,}$/',
    'password: [see 1Password](https://example.com/a1)',
    'password: ENC[AES256_GCM,data:abc1,iv:x2]',
    '{"password":null,"port":5432}',
    'password=;port=5432;user1=a',
    String.raw`{"text":"password: required\n\n2. Next1234"}`,
    'setPassword(value1): Promise<Array2>',
    'password=>hash1(password)',
    'pwd: /repo/pkg1/src',
    'pwd: config/app2.yml',
    'pwd: %DB_PASS1%',
    'pwd: Config/App2.yml',
    'password: ab12****cd34',
    'password: v1-{{env2}}-x',
    String.raw`password: [A-Z]{2}\d{8}`,
    'bypass: abc12345',
    'isFirstPass: abc12345',
    '--- PASS: TestShareV2 (0.31s)',
    'First pass: normalize2tokens',
    '| Secret | Used by |\n|---|---|\n| `AUTH0_CLIENT_SECRET` | web |\n| postgres15-auth | db |',
    'API key:\n- `CONTEXT7_API_KEY`',
    '| Token | Value |\n|---|---|\n| `--color-background-100` | #fff |',
    '| Provider | Password |\n|---|---|\n| x | argon2id |\n| y | abc12345 in the vault |',
    'password:\n  argon2id:\n    memory: 65536',
    'password: f"{pw1}abcd"',
    'password: "#{pw1}abcd"',
    'secret := []byte{0x00, 0x01}',
    'docker run --name mysql -p3306:3306/tcp x',
    'pwd: apps/web2/src',
    'password:\n  minLength: 8',
    'Password:\nsee the vault entry db1',
    '| Password | Rule |\n|---|---|\n| required | min8characters |\n| `<value1234>` | x |',
    '| Password | Rule |\n|---|---|\n\n| Name | Code |\n| abc12345 | x |',
    'mysql -h db1 -p app1',
    'curl -u "$USER1:$PASS1" https://example.com',
    'curl https://example.com:8443/a1b2c3',
  ])('allows %s', text => {
    expect(applyPublicationScrubber(text, {redact: false}).blocker).toBeUndefined();
  });
});

describe('scrubberBlocker', () => {
  it('returns the first blocking pattern name', () => {
    expect(scrubberBlocker(fixture('sk-', 'abcdefghijklmnopqr1234'))).toBe('API key (sk-...)');
  });

  it('returns undefined when nothing blocks', () => {
    expect(scrubberBlocker('plain prose')).toBeUndefined();
  });
});

describe('stripPersonalProvenance', () => {
  it('removes supersedes and archived_from lines from the header block', () => {
    const input = EffectArray.join(
      [
        'MEMORY',
        'kind: durable',
        'project: foo',
        'supersedes: threadnote://user/me/memories/old.md',
        'archived_from: threadnote://user/me/memories/archive.md',
        '',
        'Body text mentioning supersedes: should NOT be stripped.',
        'archived_from: also kept here.',
      ],
      '\n',
    );
    const out = stripPersonalProvenance(input);
    expect(out).not.toMatch(/^supersedes:/m);
    expect(out).not.toMatch(/^archived_from: threadnote/m);
    expect(out).toContain('Body text mentioning supersedes:');
    expect(out).toContain('archived_from: also kept here.');
  });

  it('removes references lines from the header block but not the body', () => {
    const input = EffectArray.join(
      [
        'MEMORY',
        'kind: durable',
        'project: foo',
        'references: threadnote://user/me/memories/durable/projects/foo/a.md',
        'references: threadnote://user/me/memories/handoffs/active/foo/b.md',
        '',
        'Body mentioning references: should NOT be stripped.',
      ],
      '\n',
    );
    const out = stripPersonalProvenance(input);
    expect(out).not.toMatch(/^references:/m);
    expect(out).toContain('Body mentioning references:');
  });

  it('removes local candidate, session, evidence, and relation provenance', () => {
    const input = EffectArray.join(
      [
        'MEMORY',
        'schema_version: 2',
        'kind: durable',
        'candidate_id: review-abc-1',
        'source_session_id: local-session',
        'evidence: /Users/me/repo/file.ts',
        'relation: evidence_for threadnote://user/me/memories/private.md',
        'authority: user_approved',
        'trust: approved',
        '',
        'Reviewed body.',
      ],
      '\n',
    );

    const out = stripPersonalProvenance(input);

    expect(out).not.toMatch(/^(?:candidate_id|source_session_id|evidence|relation):/m);
    expect(out).toContain('authority: user_approved');
    expect(out).toContain('trust: approved');
    expect(out).toContain('Reviewed body.');
  });

  it('preserves only validated stable memory relations for shared publication', () => {
    const input = EffectArray.join(
      [
        'MEMORY',
        'kind: durable',
        'project: foo',
        'relation: depends_on threadnote://memory/tn_shared_dependency',
        'relation:references threadnote://memory/tn_compact_shared_dependency',
        'relation: references threadnote://user/me/memories/durable/projects/foo/private.md',
        'relation:depends_on threadnote://user/me/memories/durable/projects/foo/compact-private.md',
        ' relation: depends_on threadnote://user/me/memories/durable/projects/foo/indented-private.md',
        'relation: unknown threadnote://memory/tn_not_allowed',
        'relation: evidence_for threadnote://memory/not-a-memory-id',
        '',
        'Shared body.',
      ],
      '\n',
    );

    expect(stripPersonalProvenance(input)).not.toMatch(/^relation:/m);

    const shared = stripPersonalProvenanceForSharedPublication(input);
    expect(shared).toContain('relation: depends_on threadnote://memory/tn_shared_dependency');
    expect(shared).toContain('relation:references threadnote://memory/tn_compact_shared_dependency');
    expect(shared).not.toContain('private.md');
    expect(shared).not.toContain('compact-private.md');
    expect(shared).not.toContain('indented-private.md');
    expect(shared).not.toContain('tn_not_allowed');
    expect(shared).not.toContain('not-a-memory-id');
    expect(shared).toContain('Shared body.');
  });

  it('blocks enrolled-topic projection before removing any provenance, including malformed manifest headers', () => {
    const input = EffectArray.join(
      ['MEMORY', 'kind: durable', 'consolidation: retained origin', 'topic_maintenance: {}', '', 'Body.'],
      '\n',
    );
    expect(() => stripPersonalProvenanceForSharedPublication(input)).toThrow(/reviewed existing-target Git proposal/);
    expect(() =>
      stripPersonalProvenanceForSharedPublication(
        Effect.pipe(input, EffectString.replace('topic_maintenance:', ' topic_maintenance :')),
      ),
    ).toThrow(/reviewed existing-target Git proposal/);
    expect(input).toContain('consolidation: retained origin');
    expect(
      stripPersonalProvenanceForSharedPublication('MEMORY\nkind: durable\n\nMention topic_maintenance: in prose.'),
    ).toContain('Mention topic_maintenance:');
  });

  fcProp(
    it,
    'shared publication keeps identity-alias relations and drops local projection URIs',
    {
      rows: FC.uniqueArray(
        FC.record({
          id: FC.stringMatching(/^[A-Za-z0-9]{8}$/u).map(suffix => `tn_${suffix}`),
          kind: FC.constantFrom('alias' as const, 'local' as const),
          type: FC.constantFrom(...MEMORY_RELATION_TYPES),
        }),
        {maxLength: 6, minLength: 1, selector: row => row.id},
      ),
    },
    ({rows}) => {
      const headers = EffectArray.map(rows, row =>
        row.kind === 'alias'
          ? `relation: ${row.type} threadnote://memory/${row.id}`
          : `relation: ${row.type} threadnote://user/me/memories/durable/projects/foo/${row.id}.md`,
      );
      const input = EffectArray.join(['MEMORY', 'kind: durable', ...headers, '', 'Body.'], '\n');
      const published = stripPersonalProvenanceForSharedPublication(input);

      expect(stripPersonalProvenance(input)).not.toMatch(/^relation:/m);
      for (const row of rows) {
        if (row.kind === 'alias') {
          expect(published).toContain(`relation: ${row.type} threadnote://memory/${row.id}`);
        } else {
          expect(published).not.toContain(`${row.id}.md`);
        }
      }
      expect(published).toContain('Body.');
    },
    {fastCheck: {numRuns: 100}},
  );

  it('leaves content unchanged when there is no header to strip', () => {
    const input = 'just a body\nwith no provenance';
    expect(stripPersonalProvenance(input)).toBe(input);
  });

  it('handles input with no blank line (entire content is header)', () => {
    const input = EffectArray.join(['MEMORY', 'supersedes: threadnote://x', 'project: y'], '\n');
    const out = stripPersonalProvenance(input);
    expect(out).not.toMatch(/^supersedes:/m);
    expect(out).toContain('project: y');
  });

  it('strips generated hygiene trailers before sharing without removing authored prose', () => {
    const personalUri = 'threadnote://user/me/memories/handoffs/archived/threadnote/private-task.md';
    const generated = EffectArray.join(
      [
        'MEMORY',
        'kind: durable',
        'project: threadnote',
        '',
        'Public durable contract.',
        '',
        '<!-- threadnote:hygiene-sources:v1 -->',
        '## Threadnote Hygiene Sources',
        '',
        `- ${personalUri}`,
      ],
      '\n',
    );
    const authored = EffectArray.join(
      [
        'MEMORY',
        'kind: durable',
        'project: threadnote',
        '',
        'Public durable contract.',
        '',
        '## Threadnote Hygiene Sources',
        '',
        'This heading is ordinary user-authored prose.',
      ],
      '\n',
    );
    const legacyGenerated = Effect.pipe(
      generated,
      EffectString.replace('<!-- threadnote:hygiene-sources:v1 -->\n', ''),
    );

    const scrubbed = stripPersonalProvenance(generated);

    expect(scrubbed).toContain('Public durable contract.');
    expect(scrubbed).not.toContain('threadnote:hygiene-sources');
    expect(scrubbed).not.toContain(personalUri);
    expect(stripPersonalProvenance(legacyGenerated)).not.toContain(personalUri);
    expect(stripPersonalProvenance(authored)).toBe(authored);
  });
});

describe('setMemoryVisibility', () => {
  it('changes visibility without changing stable identity or unknown headers', () => {
    const personal = EffectArray.join(
      [
        'MEMORY',
        'schema_version: 3',
        'memory_id: tn_stable',
        'kind: durable',
        'timestamp: 2026-07-27T00:00:00.000Z',
        'visibility: personal',
        'future_field: preserved',
        '',
        'Body.',
      ],
      '\n',
    );

    const shared = setMemoryVisibility(personal, 'shared');

    expect(shared).toContain('memory_id: tn_stable');
    expect(shared).toContain('visibility: shared');
    expect(shared).toContain('future_field: preserved');
    expect(shared).not.toContain('visibility: personal');
  });

  it('adds missing visibility to legacy memory headers and ignores non-memory documents', () => {
    const legacy = EffectArray.join(
      ['HANDOFF', 'kind: handoff', 'timestamp: 2026-07-27T00:00:00.000Z', '', 'Body.'],
      '\n',
    );
    expect(setMemoryVisibility(legacy, 'shared')).toContain(
      'timestamp: 2026-07-27T00:00:00.000Z\nvisibility: shared\n\nBody.',
    );
    expect(setMemoryVisibility('plain Markdown', 'shared')).toBe('plain Markdown');
  });
});

describe('URL password rule', () => {
  const caught: ReadonlyArray<readonly [string, string, string]> = [
    ['empty user redis', fixture('redis://:', 'hunter2pw@cache.example.com:6379/0'), 'hunter2pw'],
    ['rediss scheme', fixture('rediss://app:', 'hunter2pw@cache.example.com:6380/0'), 'hunter2pw'],
    ['amqp scheme', fixture('amqp://guest:', 'hunter2pw@mq.example.com:5672/vhost'), 'hunter2pw'],
    ['compound scheme', fixture('postgresql+psycopg2://app:', 'hunter2pw@db.example.com/app'), 'hunter2pw'],
    ['percent-encoded password', fixture('https://app:', 'p%40ss%2Fw0rd@host.example.com/x'), 'w0rd'],
    ['double-quoted password with a space', fixture('mysql://app:"', 'hunter2 pw"@db.example.com/app'), 'hunter2'],
    [
      'single-quoted password with a space and an at sign',
      fixture("mysql://app:'", "hunt@r2 pw'@db.example.com/app"),
      'r2 pw',
    ],
    ['password with a raw slash', fixture('redis://:', 'hunt/er2pw@cache.example.com/0'), 'er2pw'],
    ['all-digit password', fixture('redis://app:', '12345678@cache.example.com/0'), '12345678'],
    ['password before a quoted host', fixture('postgres://app:', 'hunter2pw@"$HOST"'), 'hunter2pw'],
    ['IPv6 host with empty user', fixture('redis://:', 'hunter2pw@[::1]:6379/0'), 'hunter2pw'],
    ['digits then a raw slash with an empty user', fixture('redis://:', '4821/Kx9w@h.example.com/0'), 'Kx9w'],
    ['password with ://', fixture('redis://app:', 'pa://ssw0rd@h.example.com/0'), 'ssw0rd'],
    ['host named sha256 with a port', fixture('postgres://app:', 'hunter2pw@sha256:5432/app'), 'hunter2pw'],
    ['Azure-style user with an at sign', fixture('mysql://admin@srv:', 'hunter2pw@srv.example.com/db'), 'hunter2pw'],
    [
      'second URL after a URL with only a port',
      fixture('http://host.example.com:8080 and redis://:', 'hunter2pw@cache.example.com/0'),
      'hunter2pw',
    ],
  ];

  it.each(caught)('catches %s', (_name, url, password) => {
    const text = `before ${url} after`;
    expect(credentialScrubberBlocker(text)).toBe('URL password');
    expect(scrubberBlocker(text)).toBe('URL password');
    expect(detectSecretMatches(text)).toContain('URL password');
    for (const redacted of [redactSensitiveText(text), redactCredentialText(text)]) {
      expect(redacted).not.toContain(password);
      expect(redacted).toMatch(/^before .* after$/);
    }
  });

  const harmless: readonly string[] = [
    'http://localhost:8080/@vite/client',
    'https://host.example.com:8080/p?x=a:b@c',
    'https://host.example.com:8080?x=@y',
    'https://host.example.com:8080#@y',
    'git remote add origin git@github.com:org/repo.git',
    'ssh://git@host.example.com:22/path@x',
    'https://user@host.example.com/path',
    'https://user:@host.example.com/path',
    'https://host.example.com/a:b@c',
    'https://host.example.com?x=a:b@c',
    'http://[::1]:8080/a@b',
    'docker://registry.example.com:5000/img:tag@sha256:0123456789abcdef',
    'redis://host.example.com:6379/0',
    'docker://alpine:3.19@sha256:0123456789abcdef0123456789abcdef',
    'git+ssh://git@github.com:org/repo.git@main',
  ];

  it.each(harmless)('leaves %s unchanged', text => {
    expect(redactSensitiveText(text)).toBe(text);
    expect(redactCredentialText(text)).toBe(text);
    expect(credentialScrubberBlocker(text)).toBeUndefined();
    expect(scrubberBlocker(text)).toBeUndefined();
    expect(detectSecretMatches(text)).toEqual([]);
  });

  it('scans long adversarial input in linear time', () => {
    // The old rules scan quadratically over repeated 'http://b:c,' (seconds to minutes at this size).
    const inputs = [
      Effect.pipe('http://b:c,', EffectString.repeat(100_000)),
      Effect.pipe('a', EffectString.repeat(1_000_000)),
      Effect.pipe('a+.-', EffectString.repeat(250_000)),
      Effect.pipe('eyJ-', EffectString.repeat(50_000)),
      `http://a${Effect.pipe('/home', EffectString.repeat(40_000))}`,
    ];
    for (const input of inputs) {
      expect(credentialScrubberBlocker(input)).toBeUndefined();
      expect(redactCredentialText(input)).toBe(input);
    }
  }, 30_000);

  it.each([
    ['password:', ''],
    ['password=f([{', ''],
    ['|-', ''],
    ['curl -u a', ''],
    ['password:```\n', ''],
    ['|password|<a>' + Effect.pipe('</_>', EffectString.repeat(100_000)), 'a1|'],
    ['|password', '\n|-|\n' + Effect.pipe('|a|\n', EffectString.repeat(100_000))],
  ])(
    'scans many %j without a value in linear time',
    (unit, end) => {
      const input = Effect.pipe(unit, EffectString.repeat(100_000)) + end;
      expect(applyPublicationScrubber(input, {redact: false}).blocker).toBeUndefined();
    },
    30_000,
  );

  it('redacts many values in text without spaces in linear time', () => {
    const count = 60_000;
    expect(redactCredentialText(Effect.pipe('{id:12,token:"made-up",kind:"none"},', EffectString.repeat(count)))).toBe(
      Effect.pipe('{id:12,token:[REDACTED],kind:"none"},', EffectString.repeat(count)),
    );
  }, 30_000);

  it('still catches a URL password after a million colons', () => {
    const text = fixture(
      'http://b',
      Effect.pipe(':', EffectString.repeat(1_000_000)),
      ' redis://:',
      'hunter2pw@h.example.com/0',
    );
    expect(credentialScrubberBlocker(text)).toBe('URL password');
  });
});

describe('quoted credential keys', () => {
  const redacted: ReadonlyArray<readonly [string, string, string]> = [
    ['spaced JSON', '{"password": "made-up", "a": 1}', '{"password": "[REDACTED]", "a": 1}'],
    ['single quotes', "{'token': 'made-up'}", "{'token': '[REDACTED]'}"],
    ['a key with a space', '{"db password": "made-up"}', '{"db password": "[REDACTED]"}'],
    ['JSON in a JSON string', String.raw`"{\"token\":\"made-up\"}"`, String.raw`"{\"token\":\"[REDACTED]\"}"`],
    [
      'JSON in two JSON strings',
      String.raw`{\\\"token\\\":\\\"a\\\\\\\"b\\\",1}`,
      String.raw`{\\\"token\\\":\\\"[REDACTED]\\\",1}`,
    ],
    ['an escaped quote', String.raw`{"secret": "a\"b", "c": 1}`, '{"secret": "[REDACTED]", "c": 1}'],
    [
      'an escaped quote in escaped JSON',
      String.raw`{\"secret\":\"a\\\"b\",1}`,
      String.raw`{\"secret\":\"[REDACTED]\",1}`,
    ],
    ['a last escaped backslash', String.raw`{"secret": "a\\", "c": "d"}`, '{"secret": "[REDACTED]", "c": "d"}'],
    [
      'a last backslash in escaped JSON',
      String.raw`{\"secret\":\"a\\\\\",\"c\":1}`,
      String.raw`{\"secret\":\"[REDACTED]\",\"c\":1}`,
    ],
    ['a number', '{"password":12345}', '{"password":"[REDACTED]"}'],
    ['a number in escaped JSON', String.raw`{\"password\": -1.5e3,`, String.raw`{\"password\": \"[REDACTED]\",`],
    ['a nested object', '{"credentials": {"password": "made-up"}}', '{"credentials": {"password": "[REDACTED]"}}'],
    ['a cut-off string', '{"password": "made up, a: b\nnext "x"', '{"password": "[REDACTED]\nnext "x"'],
    ['a cut-off string that ends in a colon', '{"password": "made-up:', '{"password": "[REDACTED]'],
    ['a cut-off string with padding', '"token": "bWFkZS11cA==\nnext', '"token": "[REDACTED]\nnext'],
    [
      'text before a key at the end of a cut-off string',
      '"token": "made-up client_secret:\n made-up"',
      '"token": "[REDACTED]client_secret:\n [REDACTED]',
    ],
    [
      'a key at the end of a cut-off string',
      '"sessionId":"client_secret:\n made-up"',
      '"sessionId":"client_secret:\n [REDACTED]',
    ],
    ['a string on the next line', '"token":\n  "made-up"', '"token":\n  "[REDACTED]"'],
    ['a nested YAML key', '"credentials":\n  password: made-up', '"credentials":\n  password: [REDACTED]'],
    [
      'a nested quoted YAML key',
      '"credentials":\n  "password": "made-up"',
      '"credentials":\n  "password": "[REDACTED]"',
    ],
    ['a key after a quoted word', 'Invalid "token": password: made-up', 'Invalid "token": password: [REDACTED]'],
    ['a bare authorization', '"session": Authorization: Bearer opaque12', '"session": Authorization: [REDACTED]'],
    [
      'an escaped line break',
      String.raw`\"token\": abc\npassword: made-up`,
      String.raw`\"token\": abc\npassword: [REDACTED]`,
    ],
    ['a URL with a comma', fixture('"credentials": https://u:', 'made,up@host.test/p'), '"credentials": <secret>'],
    ['a value before a colon', '"password": "hunter": bad', '"password": "[REDACTED]": bad'],
    [
      'a number at the end of a JSON string',
      String.raw`{"m":"\"token\": 123","b":1}`,
      String.raw`{"m":"\"token\": \"[REDACTED]\"","b":1}`,
    ],
    ['mixed quotes', String.raw`{\'token\': "made-up"}`, String.raw`{\'token\': "[REDACTED]"}`],
    ['TOML', '"api-key" = "made-up"\nb = "c"', '"api-key" = "[REDACTED]"\nb = "c"'],
    ['PHP or Ruby', `'password' => 'made up', token => "made-up"`, `'password' => '[REDACTED]', token => [REDACTED]`],
    ['one word with an arrow', String.raw`{password=>"made\"up"}`, '{password=[REDACTED]'],
    ['a function in code', 'token => hash(token)', 'token =[REDACTED] hash(token)'],
  ];
  it.each(redacted)('redacts %s', (_name, text, expected) => {
    expect(redactCredentialText(text)).toBe(expected);
    expect(redactCredentialText(expected)).toBe(expected);
  });

  it.each([
    '{"token": true, "secret": false, "password": null}',
    String.raw`{\n \"token\": true\n}`,
    '{"password": "", "token":\'\'}',
    '{"name": "value", "count": 1}',
    'if ("token" === kind) return;',
    String.raw`{"error":"Invalid \"token\":","a":1}`,
    '"token" = kind',
  ])('leaves %s unchanged', text => {
    expect(redactCredentialText(text)).toBe(text);
  });

  it('redacts a credential on the line after its scheme', () => {
    const text = fixture('"authorization": "Bearer\n', 'madeupmadeupmadeupmadeup1234"');
    expect(redactCredentialText(text)).toBe('"authorization": "<secret>"');
    expect(redactCredentialText('"credentials":"Authorization: Bearer\n made-up"')).toBe(
      '"credentials":"Authorization: [REDACTED]"',
    );
  });

  it('keeps JSON valid', () => {
    const value = {id: 7, password: 'a"b\\', nested: [{token: 12, note: 'c"d'}], session: null};
    const expected = {id: 7, password: '[REDACTED]', nested: [{token: '[REDACTED]', note: 'c"d'}], session: null};
    expect(JSON.parse(redactSensitiveText(JSON.stringify(value)))).toEqual(expected);
    expect(JSON.parse(JSON.parse(redactSensitiveText(JSON.stringify(JSON.stringify(value, null, 2)))))).toEqual(
      expected,
    );
  });
});

describe('redaction of a value after a credential label', () => {
  it.each([
    ['**Password:** made-up-1', '**Password:** [REDACTED]'],
    ['*Password:* `made-up-1`', '*Password:* `[REDACTED]`'],
    ['**Password**: made-up-1', '**Password**: [REDACTED]'],
    ['**API key:** made-up-1', '**API key:** [REDACTED]'],
    ['__Token:__ made-up-1-made-up-2-made', '__Token:__ [REDACTED]'],
    ['passwd: made-up-1', 'passwd: [REDACTED]'],
    ['| password | made-up-1 |', '| password | [REDACTED] |'],
    ['| **Password:** | made-up-1 |', '| **Password:** | [REDACTED] |'],
    // The publication rule does not find these values.
    ['password: hunterhunter', 'password: [REDACTED]'],
    ['password: abc123', 'password: [REDACTED]'],
    ['password = "correct horse battery"', 'password = [REDACTED]'],
    ['Authorization: Bearer abcdef123456', 'Authorization: [REDACTED]'],
    ['GITHUB_TOKEN=made-up-1', 'GITHUB_TOKEN=[REDACTED]'],
    ['client_secret=abcdefgh', 'client_secret=[REDACTED]'],
    ['"password": "made-up"', '"password": "[REDACTED]"'],
    // The text after the marks is the next key or scheme, not the value.
    ['**Credentials:**\npassword: hunter', '**Credentials:**\npassword: [REDACTED]'],
    ['| Credentials: | password: hunter |', '| Credentials: | password: [REDACTED] |'],
    ['**Authorization:** Basic bWFkZTp1cC1tYWRlLXVw', '**Authorization:** <secret>'],
    // The publication rule must not remove the start of a text that a pattern finds.
    ['api key: made-up-1;Bearer abcdefghij1234567890zz', 'api key: [REDACTED]>'],
    // The value is on a line below the key.
    ['password:\n```\nmade up words\n```\nNext text', 'password:\n```\n[REDACTED]\n```\nNext text'],
    ['password: ~~~text\nmade-up\n~~~', 'password: ~~~text\n[REDACTED]\n~~~'],
    ['**Token:**\n\n> ```\n> made-up-0123456789abcd\n> ```', '**Token:**\n\n> ```\n> [REDACTED]\n> ```'],
    ['password:\n\n\n- made-up\nNext text', 'password:\n\n\n- [REDACTED]\nNext text'],
    ['password: ```made-up ```\nNext text', 'password: [REDACTED] ```\nNext text'],
    // The quote does not close.
    ['password="one two\r\nNext text', 'password=[REDACTED]\r\nNext text'],
    ["token: 'one two", 'token: [REDACTED]'],
    ['password="one Bearer\nmade-up-0123456789abcd', 'password=[REDACTED]'],
    ['password="one token:\nmade-up', 'password=[REDACTED]\n[REDACTED]'],
    ["grep 'password=' src/a.ts", "grep 'password=[REDACTED] src/a.ts"],
    // The next field is a key too.
    ['Credentials:\npassword: made-up', 'Credentials:\npassword: [REDACTED]'],
    ['Credentials:\nAuthorization: Basic bWFkZTp1cC0xMjM0NTY=', 'Credentials:\nAuthorization: <secret>='],
    ['Credentials:\nToken: {"password": "made up"}', 'Credentials:\nToken: [REDACTED] "[REDACTED]"}'],
    ['secret:\r\n> made-up-1\r\nNext text', 'secret:\r\n> [REDACTED]\r\nNext text'],
  ])('redacts %j', (text, expected) => {
    expect(redactSensitiveText(text)).toBe(expected);
    expect(redactCredentialText(text)).toBe(expected);
  });
});

describe('an authorization scheme', () => {
  it.each([
    [
      'curl -H "Authorization: Basic made-up-1" https://a.example',
      'curl -H "Authorization: Basic [REDACTED]" https://a.example',
    ],
    ['authorization=Digest made-up-1', 'authorization=Digest [REDACTED]'],
    ['Authorization: SSWS made-up-1', 'Authorization: SSWS [REDACTED]'],
    ['Proxy-Authorization:\n  token made-up-1, then text', 'Proxy-Authorization:\n  token [REDACTED], then text'],
    ['Authorization: `Basic made-up-1`', 'Authorization: `Basic [REDACTED]`'],
    ['{Authorization=[Basic made-up-1]}', '{Authorization=[Basic [REDACTED]]}'],
    ['Authorization: Digest username="made",\n  response="made-up-1"\nNext', 'Authorization: Digest [REDACTED]\nNext'],
    ['{"a":"Authorization: Digest b=made-up-1\\" c"}', '{"a":"Authorization: Digest [REDACTED]\\" c"}'],
    ['Authorization: Bearer made-up-1', 'Authorization: [REDACTED]'],
  ])('redacts the value and blocks the publish of %j', (text, redacted) => {
    expect(redactSensitiveText(text)).toBe(redacted);
    expect(redactCredentialText(text)).toBe(redacted);
    expect(applyPublicationScrubber(text, {redact: false}).blocker).toBeDefined();
  });

  it.each([
    // This value is too short to block a publish.
    ['Authorization: Basic made-up\nNext text', 'Authorization: Basic [REDACTED]\nNext text'],
    ['Authorization: token :\n{"password": "made up"}', 'Authorization: [REDACTED] :\n{"password": "[REDACTED]"}'],
  ])('redacts %j', (text, redacted) => {
    expect(redactSensitiveText(text)).toBe(redacted);
  });

  it.each([
    'Authorization: Basic access is described below',
    'Authorization: Basic authentication.\nNext text',
    'Authorization: token $MADE_UP_1',
    'Authorization: Digest or Basic, see src/v2/auth.ts',
    'Authorization: token src/v2/auth.ts',
    'Use `Authorization: Basic credentials` here.',
  ])('leaves %j unchanged and lets it pass', text => {
    expect(redactSensitiveText(text)).toBe(text);
    expect(applyPublicationScrubber(text, {redact: false}).blocker).toBeUndefined();
  });
});

describe('text below a credential label', () => {
  it.each([
    '**Session:** Worked on the parser',
    '**Session:**\n- Worked on the parser',
    'token:\nstatus: active',
    'session_id:\n- kind: durable',
    'Tokens:\n\n## Next heading',
    'password:\n```\n```\nNext text',
    '```npm test```\n```yaml\npassword:\n```\n\n# Title\nNext text',
    'Create a token:\n```bash\nthreadnote token create\n```',
    'Files for the token:\n- src/v2/token.ts\n- readFirst',
  ])('leaves %j unchanged', text => {
    expect(redactSensitiveText(text)).toBe(text);
  });
});

describe('token counts', () => {
  it.each([
    'max_tokens: 4096',
    'min-tokens = 1',
    'budgetTokens=123456789',
    '(maxOutputTokens=4096)',
    '[min_new_tokens=2]',
    'Use `input_tokens: 12`; `total-tokens=34`.',
    'reasoningTokens: 5, then stop',
    'token_count=1; token-limit=2. tokenBudget: 3',
    '**max_tokens:** 4096',
    '| max_tokens: | 4096 |',
    'run --max-tokens=4096 --max-context-tokens=8 \\\n  --token-limit=9',
    '{"max_tokens": 4096,"completionTokens":7}',
    "{'prompt_tokens': 12}",
    String.raw`{\n  \"max_thinking_tokens\": 4096\n}`,
  ])('leaves %s unchanged', text => {
    expect(redactSensitiveText(text)).toBe(text);
  });

  it.each([
    ['a string', 'max_tokens: "4096"', 'max_tokens: [REDACTED]'],
    ['a string under a quoted key', '{"max_tokens": "4096"}', '{"max_tokens": "[REDACTED]"}'],
    ['token', 'token: 4096', 'token: [REDACTED]'],
    ['tokens', '{"tokens": 4096}', '{"tokens": "[REDACTED]"}'],
    ['password', 'password=4096', 'password=[REDACTED]'],
    ['api_key', '{"api_key": 4096}', '{"api_key": "[REDACTED]"}'],
    ['new_tokens', 'new_tokens: 4096', 'new_tokens: [REDACTED]'],
    ['a prefixed key', 'session_max_tokens: 4096', 'session_max_tokens: [REDACTED]'],
    ['a key after other characters', 'secret/max_tokens=4096', 'secret/max_tokens=[REDACTED]'],
    ['a quoted key with more words', '{"secret max_tokens": 4096}', '{"secret max_tokens": "[REDACTED]"}'],
    ['a key with an escaped quote', String.raw`{"a\"max_tokens": 1}`, String.raw`{"a\"max_tokens": "[REDACTED]"}`],
    ['10 digits', 'max_tokens: 1234567890', 'max_tokens: [REDACTED]'],
    ['10 digits under a quoted key', '{"max_tokens":1234567890}', '{"max_tokens":"[REDACTED]"}'],
    ['a signed number', '{"max_tokens":-4096}', '{"max_tokens":"[REDACTED]"}'],
    ['a decimal', 'max_tokens: 1.5', 'max_tokens: [REDACTED]'],
    ['a separated number', 'max_tokens: 4_096', 'max_tokens: [REDACTED]'],
    ['a letter tail', 'max_tokens=4096abc', 'max_tokens=[REDACTED]'],
    ['a slash tail', 'max_tokens=4096/abc', 'max_tokens=[REDACTED]'],
    ['a query tail', 'max_tokens=4096&token=x', 'max_tokens=[REDACTED]'],
    ['a comma tail', 'max_tokens=4096,made-up', 'max_tokens=[REDACTED]'],
    ['a no-break space tail', 'max_tokens=4096 made-up', 'max_tokens=[REDACTED]'],
    ['text after a redacted string', 'password="made-up"max_tokens=4096', 'password=[REDACTED]max_tokens=[REDACTED]'],
    [
      'text after a quote in a redacted string',
      '"password":"made"max_tokens": 4096',
      '"password":"[REDACTED]"max_tokens": "[REDACTED]"',
    ],
    ['the end of a cut-off string', '"token": "a max_tokens:\n 12"', '"token": "[REDACTED]max_tokens:\n [REDACTED]'],
    [
      'a number on a later line',
      'token_limit:\n12 max_tokens\n= 3',
      'token_limit:\n[REDACTED] max_tokens\n= [REDACTED]',
    ],
    ['a later secret', 'max_tokens=4096, password=made-up', 'max_tokens=4096, password=[REDACTED]'],
    ['a later JSON secret', '{"max_tokens":4096,"token":"made-up"}', '{"max_tokens":4096,"token":"[REDACTED]"}'],
  ])('redacts %s', (_name, text, expected) => {
    expect(redactCredentialText(text)).toBe(expected);
  });

  const long = `a1${EffectString.repeat(90)('b')}`;
  it.each([
    ['**password**: made-up-1', '**password**: [REDACTED]'],
    ['passwd: made-up-1 and more', 'passwd: [REDACTED] and more'],
    ['**Passwd:** made-up-1 and more', '**Passwd:** [REDACTED] and more'],
    ['| passwd | made:up-1 | note |', '| passwd | [REDACTED] | note |'],
    ['`passphrase`: `made-up-1`', '`passphrase`: `[REDACTED]`'],
    ['the api key: made-up-1, then', 'the api key: [REDACTED], then'],
    ['private_key=made-up-1', 'private_key=[REDACTED]'],
    [`access_key: ${long} end`, 'access_key: [REDACTED] end'],
    ...EffectArray.map([',', ';', '*', '<', '"', '\\"', ');'], mark => [
      `passwd: made-up-1${mark}Tail end`,
      'passwd: [REDACTED] end',
    ]),
    ['{"passwd":"made-up-1","b":1}', '{"passwd":"[REDACTED]","b":1}'],
    [String.raw`{\"passwd\":\"made-up-1\",\"b\":1}`, String.raw`{\"passwd\":\"[REDACTED]\",\"b\":1}`],
    ['**passwd: made-up-1** and (passwd: made-up-1); end', '**passwd: [REDACTED]** and (passwd: [REDACTED]); end'],
    ['access_key: made-up-1\npasswd=made-up-2', 'access_key: [REDACTED]\npasswd=[REDACTED]'],
  ])('redacts the value that blocks a publication in %s', (text, expected) => {
    expect(applyPublicationScrubber(text, {redact: true}).blocker).toBeDefined();
    expect(redactCredentialText(text)).toBe(expected);
    expect(redactCredentialText(expected)).toBe(expected);
  });

  it.each(['passwd: required', 'access_key: $ACCESS_KEY_1', 'the primary_key: users-id-1', 'cat /Users/tester/passwd'])(
    'keeps %s, which holds no credential',
    text => expect(redactCredentialText(text)).toBe(text),
  );
});
