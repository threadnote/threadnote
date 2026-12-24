import {
  Array as EffectArray,
  Cause,
  Clock,
  Console,
  Effect,
  type Fiber,
  FileSystem,
  Option,
  Path,
  Predicate,
  Record as EffectRecord,
  Ref,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {errorMessage, fromPromiseInterruptible} from '@threadnote/platform/errors';
import {sha256HexSync} from '@threadnote/platform/sha256';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {readTeamsFile, shareTeamAccess} from '../share/index.js';
import type {ShareInitOptions} from '../types.js';
import {catchLogged} from './lane.js';
import type {TeamMemoryS3Config} from './object_store.js';
import type {TeamMemoryWriteRate} from './write_rate.js';

/** Share IDs use the team-name rules of the share registry in the data home. */
const ShareId = Schema.String.check(Schema.isPattern(/^(?!\.+$)[a-z0-9][a-z0-9._-]*$/u));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

/** A bearer token label: short, lowercase, and safe to put in a log line. */
const TOKEN_LABEL = /^[a-z0-9][a-z0-9-]{0,31}$/u;

/** The longest token lifetime that a config can accept, and the lifetime without the key. */
const MAX_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;
const DEFAULT_TOKEN_LIFETIME_SECONDS = 60 * 60;

const TeamMemoryBearerTokenConfig = Schema.Struct({
  label: Schema.String,
  tokenFile: Schema.String.check(Schema.isMinLength(1)),
  writes: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal('propose')])),
});

const TeamMemoryShareConfig = Schema.Struct({
  id: ShareId,
  /**
   * The Git remote of the share. A share that is not in the share registry yet is cloned from it (config
   * onboarding), and a GitHub push webhook names the share by it. A plain `http://` remote is refused: the writer
   * sends its Git token only over HTTPS.
   */
  remote: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^(?!http:\/\/)/iu))),
  /** Durable writes from remote agents. Omitted means no: the share still serves reads, handoffs, and a purge. */
  remoteWrites: Schema.optionalKey(Schema.Boolean),
  /** Proposals from remote agents, each on its own branch of the share remote. Omitted means no. */
  remoteProposals: Schema.optionalKey(Schema.Boolean),
});

const TeamMemoryLimitsConfig = Schema.Struct({
  recallConcurrency: Schema.optionalKey(PositiveInt),
  recallQueue: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  sessionCap: Schema.optionalKey(PositiveInt),
  sessionIdleSeconds: Schema.optionalKey(PositiveInt),
  toolDeadlineSeconds: Schema.optionalKey(PositiveInt.check(Schema.isLessThan(60))),
  maxRequestBodyBytes: Schema.optionalKey(PositiveInt),
  durableWritesPerMinute: Schema.optionalKey(PositiveInt),
  durableWriteBurst: Schema.optionalKey(PositiveInt),
});

/**
 * Where the change feed and the snapshots go: an S3 bucket, whose credentials come from the environment, never from
 * this file, or, for local runs and tests only, a directory. The writer role refuses to start without it, so a pilot
 * never runs without volume recovery.
 */
const TeamMemoryObjectStoreConfig = Schema.Union([
  Schema.Struct({
    bucket: Schema.String.check(Schema.isMinLength(1)),
    prefix: Schema.optionalKey(Schema.String),
    region: Schema.optionalKey(Schema.String),
    endpoint: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({directory: Schema.String.check(Schema.isMinLength(1))}),
]);

const TeamMemoryServerConfigFile = Schema.Struct({
  version: Schema.Literal(1),
  /** One token, label `gateway`, writes allowed. A config sets this or `bearerTokens`, never both. */
  bearerTokenFile: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  bearerTokens: Schema.optionalKey(Schema.Array(TeamMemoryBearerTokenConfig).check(Schema.isMinLength(1))),
  /** The secret of the optional GitHub push webhook; without it, the webhook route does not exist. */
  githubWebhookSecretFile: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /**
   * The internal URL of the writer service, for example `http://threadnote-writer:8080`. The reader role needs it: it
   * forwards writes, and reads that its copy cannot serve yet, to the writer. Plain `http` is allowed for an
   * in-cluster Service; a user name, a password, a path, a query and a fragment are refused, so the caller bearer
   * token goes only to the writer origin.
   */
  writerUrl: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^https?:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?\/?$/u)),
  ),
  shares: Schema.Array(TeamMemoryShareConfig).check(Schema.isMinLength(1)),
  limits: Schema.optionalKey(TeamMemoryLimitsConfig),
  objectStore: Schema.optionalKey(TeamMemoryObjectStoreConfig),
  /** Decoded apart, so that no error message has a subject. See `parseIdentityAndPeople`. */
  identity: Schema.optionalKey(Schema.Unknown),
  people: Schema.optionalKey(Schema.Unknown),
});

/**
 * How the server verifies a personal token. The issuer, the key address and the public address need https; see
 * `parseTeamMemoryServerConfig` for the option that allows http in a local smoke.
 */
const TeamMemoryIdentityConfigFile = Schema.Struct({
  issuer: Schema.String,
  jwksUrl: Schema.String,
  audience: Schema.String.check(Schema.isPattern(/^\S+$/u)),
  publicUrl: Schema.String,
  maxTokenLifetimeSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({minimum: 60, maximum: MAX_TOKEN_LIFETIME_SECONDS})),
  ),
});

const TeamMemoryPersonConfigFile = Schema.Struct({
  subject: Schema.String.check(Schema.isMinLength(1)),
  label: Schema.String.check(Schema.isPattern(TOKEN_LABEL)),
  shares: Schema.Record(Schema.String, Schema.Literals(['read', 'propose', 'write'])),
  handoffs: Schema.optionalKey(Schema.Literals(['none', 'read', 'write'])),
});

const decodeIdentityConfig = Schema.decodeUnknownOption(TeamMemoryIdentityConfigFile);
const decodePersonConfig = Schema.decodeUnknownOption(TeamMemoryPersonConfigFile);

const decodeConfigFile = Schema.decodeUnknownEffect(Schema.fromJsonString(TeamMemoryServerConfigFile));

const knownKeys = (fields: Readonly<Record<string, unknown>>) => new Set(EffectRecord.keys(fields));

const KNOWN_ROOT_KEYS = knownKeys(TeamMemoryServerConfigFile.fields);
const KNOWN_SHARE_KEYS = knownKeys(TeamMemoryShareConfig.fields);
const KNOWN_TOKEN_KEYS = knownKeys(TeamMemoryBearerTokenConfig.fields);
const KNOWN_IDENTITY_KEYS = knownKeys(TeamMemoryIdentityConfigFile.fields);
const KNOWN_PERSON_KEYS = knownKeys(TeamMemoryPersonConfigFile.fields);

/** `durableWritesPerMinute` and `durableWriteBurst` size the durable write token bucket of each share. */
export interface TeamMemoryLimits extends TeamMemoryWriteRate {
  /** The largest `/mcp` POST body; a larger one gets `413` before it is parsed. */
  readonly maxRequestBodyBytes: number;
  readonly recallConcurrency: number;
  readonly recallQueue: number;
  readonly sessionCap: number;
  readonly sessionIdleSeconds: number;
  /** Below the 60-second gateway limit, so a slow call answers before the gateway gives up. */
  readonly toolDeadlineSeconds: number;
}

export const DEFAULT_TEAM_MEMORY_LIMITS: TeamMemoryLimits = Object.freeze({
  durableWriteBurst: 120,
  durableWritesPerMinute: 60,
  maxRequestBodyBytes: 1024 * 1024,
  recallConcurrency: 16,
  recallQueue: 16,
  sessionCap: 256,
  sessionIdleSeconds: 24 * 60 * 60,
  toolDeadlineSeconds: 50,
});

/** The label of the single token a legacy `bearerTokenFile` config means. */
export const TEAM_MEMORY_LEGACY_TOKEN_LABEL = 'gateway';

export interface TeamMemoryBearerToken {
  readonly label: string;
  readonly tokenFile: string;
  /** Omitted in the file means writes are allowed. */
  readonly writes: TeamMemoryTokenWrites;
}

/** The write right of a bearer token: all writes, only proposals of durable memories, or none. */
export type TeamMemoryTokenWrites = boolean | 'propose';

export interface TeamMemoryShare {
  readonly id: string;
  readonly remote?: string;
  /**
   * Durable writes from remote agents. Omitted means no. The share stays registered read-write: readiness requires
   * that, and a purge still pushes.
   */
  readonly remoteWrites?: boolean;
  /** Proposals of durable memories from remote agents. Omitted means no. */
  readonly remoteProposals?: boolean;
}

/** A right on one share. Each right includes the rights before it: read, propose, write. */
export type TeamMemoryShareRight = 'propose' | 'read' | 'write';

/** The right on the handoffs, which all shares have in common. Write includes read. */
export type TeamMemoryHandoffRight = 'none' | 'read' | 'write';

/** How the server verifies a personal token. Without it, the server accepts only the configured bearer tokens. */
export interface TeamMemoryIdentityConfig {
  readonly audience: string;
  readonly issuer: string;
  readonly jwksUrl: string;
  readonly maxTokenLifetimeSeconds: number;
  /** The public address of the MCP endpoint, for the resource metadata and the 401 answer. */
  readonly publicUrl: string;
}

/** The rule of one person. The subject only selects the rule; every output has the label. */
export interface TeamMemoryPerson {
  readonly handoffs: TeamMemoryHandoffRight;
  readonly label: string;
  readonly shares: Readonly<Record<string, TeamMemoryShareRight>>;
  readonly subject: string;
}

export interface TeamMemoryServerConfig {
  /**
   * The legacy single token file, when the config has not been normalized to `bearerTokens`. Prefer `bearerTokens`.
   */
  readonly bearerTokenFile?: string;
  readonly bearerTokens?: readonly TeamMemoryBearerToken[];
  readonly githubWebhookSecretFile?: string;
  readonly identity?: TeamMemoryIdentityConfig;
  readonly people?: readonly TeamMemoryPerson[];
  /** The writer service URL of the reader role. */
  readonly writerUrl?: string;
  readonly limits: TeamMemoryLimits;
  /** The S3 bucket, or a local directory (an absolute path) for local runs and tests. */
  readonly objectStore?: TeamMemoryS3Config | {readonly directory: string};
  readonly shares: readonly TeamMemoryShare[];
}

export class TeamMemoryConfigError extends Schema.TaggedError<TeamMemoryConfigError, {readonly brand: unique symbol}>()(
  'TeamMemoryConfigError',
  {message: Schema.String},
) {}

/** One configured bearer token after its file is read. `digest` is absent when the file is missing, empty, or unreadable. */
export interface TeamMemoryResolvedBearerToken {
  readonly digest: string | undefined;
  readonly label: string;
  readonly writes: TeamMemoryTokenWrites;
}

export interface TeamMemoryConfigSource {
  /** The current config. A changed file is read again; an invalid change keeps the last valid config. */
  readonly current: Effect.Effect<TeamMemoryServerConfig>;
  /**
   * The configured bearer tokens, each read again when its file changes. A missing, empty, or unreadable file has
   * `digest: undefined`. The server is ready only when every file is readable. Only the digest of a token is kept.
   */
  readonly bearerTokens: Effect.Effect<readonly TeamMemoryResolvedBearerToken[]>;
  /**
   * The GitHub webhook secret, read again when its file changes. `undefined` when the config names no secret file,
   * or the file is missing, empty or unreadable: the webhook route then does not exist.
   */
  readonly githubWebhookSecret?: Effect.Effect<string | undefined>;
}

/** Files are checked at most this often, so a request does not pay for a `stat` each time. */
export const TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS = 1000;

interface FileVersion {
  readonly mtime: number;
  readonly size: string;
  readonly ino: string;
}

const fileVersion = (info: FileSystem.File.Info): FileVersion => ({
  ino: String(Option.getOrUndefined(info.ino) ?? ''),
  mtime: Option.getOrUndefined(Option.map(info.mtime, date => date.getTime())) ?? 0,
  size: String(info.size),
});

const sameVersion = (left: FileVersion | undefined, right: FileVersion) =>
  left !== undefined && left.mtime === right.mtime && left.size === right.size && left.ino === right.ino;

/**
 * Keeps the parsed content of one file and reads it again only when its stat changes, at most once per check
 * interval. A failed read or parse keeps the last good value.
 */
const makeReloadingFile = Effect.fnUntraced(function* <A>(
  path: string,
  parse: (text: string) => Effect.Effect<A, TeamMemoryConfigError>,
  onReload: (previous: A, next: A) => Effect.Effect<void> = () => Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  const load = Effect.gen(function* () {
    const info = yield* fs.stat(path);
    const text = yield* fs.readFileString(path);
    return {value: yield* parse(text), version: fileVersion(info)};
  }).pipe(
    Effect.mapError(error =>
      Schema.is(TeamMemoryConfigError)(error)
        ? error
        : TeamMemoryConfigError.make({message: `${path}: ${error.message}`}),
    ),
  );
  let state = yield* load;
  let checkedAt = yield* Clock.currentTimeMillis;
  const current = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - checkedAt < TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS) return state.value;
    checkedAt = now;
    const info = yield* Effect.option(fs.stat(path));
    if (Option.isNone(info) || sameVersion(state.version, fileVersion(info.value))) return state.value;
    const reloaded = yield* Effect.result(load);
    if (reloaded._tag === 'Success') {
      const previous = state.value;
      state = reloaded.success;
      yield* onReload(previous, state.value);
    } else yield* Console.error(`Kept the last valid ${path}: ${reloaded.failure.message}`);
    return state.value;
  });
  return {read: current};
});

const invalidConfig = (message: string) => Effect.fail(TeamMemoryConfigError.make({message}));

const configRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  Predicate.isObject(value) && !EffectArray.isArray(value) ? value : undefined;

/** The keys that a message names instead of a key of `people`, which can be a subject or an email by mistake. */
const allowedKeys = (known: ReadonlySet<string>) => EffectArray.join([...known], ', ');

const unknownKey = (value: unknown, known: ReadonlySet<string>) =>
  Option.getOrUndefined(EffectArray.findFirst(EffectRecord.keys(configRecord(value) ?? {}), key => !known.has(key)));

/** A label that is safe in a message; `undefined` when the value is not a valid label. */
const safeLabel = (label: unknown) => (typeof label === 'string' && TOKEN_LABEL.test(label) ? label : undefined);

/** Names a typo such as `remoteWrite` without failing the config. The schema ignores unknown keys. */
const warnUnknownKeys = (record: Readonly<Record<string, unknown>>, known: ReadonlySet<string>, subject: string) =>
  Effect.gen(function* () {
    for (const key of EffectRecord.keys(record)) {
      if (!known.has(key)) yield* Console.error(`Team memory config: ${subject} has unknown key ${key}.`);
    }
  });

/**
 * Unknown keys of the root and of a share only warn: a misspelled `remoteWrites` leaves the share read-only. An unknown
 * key of a bearer token fails the config, because a misspelled `writes: false` would leave the token writable. The
 * message names the token by its label, or by its position when the label is not valid, and never a value.
 */
const checkUnknownConfigKeys = (text: string) =>
  Effect.gen(function* () {
    // The parser message can quote a part of the file, for example the subject of a person, so it is not passed on.
    const parsed = yield* Effect.try({
      catch: () => TeamMemoryConfigError.make({message: 'Invalid team memory config: the file is not valid JSON.'}),
      try: (): unknown => JSON.parse(text),
    });
    const root = configRecord(parsed);
    if (root === undefined) return;
    yield* warnUnknownKeys(root, KNOWN_ROOT_KEYS, 'config');
    const shares = EffectArray.isArray(root.shares) ? root.shares : [];
    let shareIndex = 0;
    for (const share of shares) {
      shareIndex += 1;
      const record = configRecord(share);
      if (record === undefined) continue;
      const id = typeof record.id === 'string' ? record.id : String(shareIndex);
      yield* warnUnknownKeys(record, KNOWN_SHARE_KEYS, `share ${id}`);
    }
    const tokens = EffectArray.isArray(root.bearerTokens) ? root.bearerTokens : [];
    let tokenIndex = 0;
    for (const token of tokens) {
      tokenIndex += 1;
      const record = configRecord(token);
      if (record === undefined) continue;
      const label = safeLabel(record.label) ?? String(tokenIndex);
      const key = unknownKey(record, KNOWN_TOKEN_KEYS);
      if (key !== undefined)
        return yield* invalidConfig(`Invalid team memory config: bearer token ${label} has unknown key ${key}.`);
    }
  });

const duplicateId = (ids: readonly string[]) => {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) return id;
    seen.add(id);
  }
  return undefined;
};

/** The bearer tokens of a config. A legacy `bearerTokenFile` is one token labelled `gateway` with writes allowed. */
export const configuredBearerTokens = (config: TeamMemoryServerConfig): readonly TeamMemoryBearerToken[] =>
  config.bearerTokens ??
  (config.bearerTokenFile === undefined
    ? []
    : [{label: TEAM_MEMORY_LEGACY_TOKEN_LABEL, tokenFile: config.bearerTokenFile, writes: true}]);

/** An absolute URL without credentials and fragment, over https unless `allowHttp` is set. */
const identityUrl = (text: string, allowHttp: boolean) =>
  Option.getOrUndefined(
    Option.filter(
      Option.liftThrowable(() => new URL(text))(),
      url =>
        (url.protocol === 'https:' || (allowHttp && url.protocol === 'http:')) &&
        url.username === '' &&
        url.password === '' &&
        !EffectString.includes('#')(text),
    ),
  );

const parseIdentity = (input: unknown, allowHttp: boolean) =>
  Effect.gen(function* () {
    const unknown = unknownKey(input, KNOWN_IDENTITY_KEYS);
    if (unknown !== undefined)
      return yield* invalidConfig(`Invalid team memory config: identity has unknown key ${unknown}.`);
    const decoded = Option.getOrUndefined(decodeIdentityConfig(input));
    if (decoded === undefined)
      return yield* invalidConfig(
        `Invalid team memory config: identity needs issuer, jwksUrl, audience and publicUrl as text, and maxTokenLifetimeSeconds, when set, as a whole number from 60 to ${MAX_TOKEN_LIFETIME_SECONDS}.`,
      );
    const addresses = {issuer: decoded.issuer, jwksUrl: decoded.jwksUrl, publicUrl: decoded.publicUrl};
    for (const [key, text] of EffectRecord.toEntries(addresses)) {
      const url = identityUrl(text, allowHttp);
      if (url === undefined || (key === 'publicUrl' && EffectString.includes('?')(text)))
        return yield* invalidConfig(
          `Invalid team memory config: identity ${key} must be an https URL without a user name, a password and a fragment${key === 'publicUrl' ? ', and without a query' : ''}.`,
        );
    }
    return {
      ...addresses,
      audience: decoded.audience,
      maxTokenLifetimeSeconds: decoded.maxTokenLifetimeSeconds ?? DEFAULT_TOKEN_LIFETIME_SECONDS,
    } satisfies TeamMemoryIdentityConfig;
  });

/** The rules of the people. A message names a person by the label or the position, never by the subject. */
const parsePeople = (input: unknown, shareIds: readonly string[], tokenLabels: readonly string[]) =>
  Effect.gen(function* () {
    if (!EffectArray.isArray(input)) return yield* invalidConfig('Invalid team memory config: people must be a list.');
    const people: TeamMemoryPerson[] = [];
    const labels = new Set(tokenLabels);
    const subjects = new Set<string>();
    let index = 0;
    for (const entry of input as readonly unknown[]) {
      index += 1;
      const name = `person ${safeLabel(configRecord(entry)?.label) ?? index}`;
      const unknown = unknownKey(entry, KNOWN_PERSON_KEYS);
      if (unknown !== undefined)
        return yield* invalidConfig(
          `Invalid team memory config: ${name} has an unknown key. The allowed keys are ${allowedKeys(KNOWN_PERSON_KEYS)}.`,
        );
      const person = Option.getOrUndefined(decodePersonConfig(entry));
      if (person === undefined)
        return yield* invalidConfig(
          `Invalid team memory config: ${name} needs a subject, a label that matches ${TOKEN_LABEL.source}, shares with read, propose or write for each share, and handoffs, when set, as none, read or write.`,
        );
      if (EffectArray.some(EffectRecord.keys(person.shares), share => !EffectArray.contains(shareIds, share)))
        return yield* invalidConfig(
          `Invalid team memory config: ${name} has a right for a share that is not in shares. The allowed shares are ${EffectArray.join(shareIds, ', ')}.`,
        );
      if (labels.has(person.label))
        return yield* invalidConfig(
          `Invalid team memory config: the label ${person.label} is used more than once in people and bearerTokens.`,
        );
      if (subjects.has(person.subject))
        return yield* invalidConfig(`Invalid team memory config: ${name} has the subject of an earlier person.`);
      labels.add(person.label);
      subjects.add(person.subject);
      people.push({
        handoffs: person.handoffs ?? 'none',
        label: person.label,
        shares: person.shares,
        subject: person.subject,
      });
    }
    return people;
  });

/** The optional personal identity of a config. `people` without `identity` would never apply, so it is an error. */
const parseIdentityAndPeople = (
  file: {readonly identity?: unknown; readonly people?: unknown},
  shareIds: readonly string[],
  tokenLabels: readonly string[],
  allowHttp: boolean,
) =>
  Effect.gen(function* () {
    if (file.identity === undefined)
      return file.people === undefined
        ? {}
        : yield* invalidConfig('Invalid team memory config: people needs identity.');
    return {
      identity: yield* parseIdentity(file.identity, allowHttp),
      people: file.people === undefined ? [] : yield* parsePeople(file.people, shareIds, tokenLabels),
    };
  });

export interface TeamMemoryConfigParseOptions {
  /** Accepts http in the identity addresses. Only for a local smoke; see `TEAM_MEMORY_ALLOW_HTTP_IDENTITY_ENV`. */
  readonly allowHttpIdentity?: boolean;
}

export const parseTeamMemoryServerConfig = (
  text: string,
  configDirectory: string,
  path: Path.Path,
  options: TeamMemoryConfigParseOptions = {},
) =>
  checkUnknownConfigKeys(text).pipe(
    Effect.andThen(
      decodeConfigFile(text).pipe(
        Effect.mapError(error => TeamMemoryConfigError.make({message: `Invalid team memory config: ${error.message}`})),
      ),
    ),
    Effect.flatMap(file => {
      const duplicatedShare = duplicateId(EffectArray.map(file.shares, share => share.id));
      if (duplicatedShare !== undefined)
        return invalidConfig(`Invalid team memory config: duplicate share id ${duplicatedShare}.`);
      if (file.bearerTokenFile !== undefined && file.bearerTokens !== undefined)
        return invalidConfig('Invalid team memory config: set bearerTokenFile or bearerTokens, not both.');
      if (file.bearerTokenFile === undefined && file.bearerTokens === undefined)
        return invalidConfig('Invalid team memory config: set bearerTokenFile or bearerTokens.');
      const bearerTokens =
        file.bearerTokens === undefined
          ? [
              {
                label: TEAM_MEMORY_LEGACY_TOKEN_LABEL,
                tokenFile: path.resolve(configDirectory, file.bearerTokenFile ?? ''),
                writes: true,
              },
            ]
          : EffectArray.map(file.bearerTokens, token => ({
              label: token.label,
              tokenFile: path.resolve(configDirectory, token.tokenFile),
              writes: token.writes ?? true,
            }));
      let tokenIndex = 0;
      const seenLabels = new Set<string>();
      const tokenFileLabels = new Map<string, string>();
      for (const token of bearerTokens) {
        tokenIndex += 1;
        if (!TOKEN_LABEL.test(token.label))
          return invalidConfig(
            `Invalid team memory config: bearer token ${tokenIndex} label "${token.label}" must match ${TOKEN_LABEL.source}.`,
          );
        if (seenLabels.has(token.label))
          return invalidConfig(`Invalid team memory config: duplicate bearer token label ${token.label}.`);
        seenLabels.add(token.label);
        const previousLabel = tokenFileLabels.get(token.tokenFile);
        if (previousLabel !== undefined)
          return invalidConfig(
            `Invalid team memory config: bearer tokens ${previousLabel} and ${token.label} use the same token file.`,
          );
        tokenFileLabels.set(token.tokenFile, token.label);
      }
      return Effect.map(
        parseIdentityAndPeople(
          file,
          EffectArray.map(file.shares, share => share.id),
          [...seenLabels],
          options.allowHttpIdentity === true,
        ),
        (personal): TeamMemoryServerConfig => ({
          bearerTokens,
          ...personal,
          ...(file.githubWebhookSecretFile === undefined
            ? {}
            : {githubWebhookSecretFile: path.resolve(configDirectory, file.githubWebhookSecretFile)}),
          ...(file.writerUrl === undefined ? {} : {writerUrl: file.writerUrl}),
          limits: {...DEFAULT_TEAM_MEMORY_LIMITS, ...file.limits},
          ...(file.objectStore === undefined
            ? {}
            : {
                objectStore:
                  'directory' in file.objectStore
                    ? {directory: path.resolve(configDirectory, file.objectStore.directory)}
                    : file.objectStore,
              }),
          shares: EffectArray.map(file.shares, share => ({
            id: share.id,
            ...(share.remote === undefined ? {} : {remote: share.remote}),
            remoteProposals: share.remoteProposals === true,
            remoteWrites: share.remoteWrites === true,
          })),
        }),
      );
    }),
  );

const sameLimits = (left: TeamMemoryLimits, right: TeamMemoryLimits) =>
  EffectArray.every(EffectRecord.keys(DEFAULT_TEAM_MEMORY_LIMITS), key => left[key] === right[key]);

interface TokenSnapshot {
  readonly checkedAt: number;
  readonly key: string;
  readonly tokens: readonly TeamMemoryResolvedBearerToken[];
}

interface SecretState {
  readonly checkedAt: number;
  readonly file: string | undefined;
  readonly secret: string | undefined;
}

/** Reads the server config at start, and again whenever the file changes, without a restart. */
export const makeTeamMemoryConfigSource = Effect.fnUntraced(function* (
  configPath: string,
  options: TeamMemoryConfigParseOptions = {},
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const absolute = path.resolve(configPath);
  let loggedReadOnlyShares: string | undefined;
  const reportReadOnlyShares = (config: TeamMemoryServerConfig) =>
    Effect.gen(function* () {
      const ids = EffectArray.join(
        EffectArray.map(
          EffectArray.filter(config.shares, share => share.remoteWrites !== true),
          share => share.id,
        ),
        ', ',
      );
      if (ids === loggedReadOnlyShares) return;
      loggedReadOnlyShares = ids;
      yield* Console.error(
        ids.length === 0
          ? 'Team memory shares without remote writes: none.'
          : `Team memory shares without remote writes: ${ids}. Set remoteWrites: true on a share to allow durable writes from remote agents.`,
      );
    });
  const {read: current} = yield* makeReloadingFile(
    absolute,
    text => parseTeamMemoryServerConfig(text, path.dirname(absolute), path, options),
    // Limits size the recall gate, the session table, the write rate and the deadline when the server starts; they are
    // not resized while requests hold permits or sessions, so a change takes effect only after a restart.
    (previous, next) =>
      Effect.andThen(
        sameLimits(previous.limits, next.limits)
          ? Effect.void
          : Console.error(
              `${absolute}: the limits changed, but limits apply only at start. Restart the server to use them.`,
            ),
        reportReadOnlyShares(next),
      ),
  );
  yield* reportReadOnlyShares(yield* current);

  // Fail closed for a token whose file is missing: that token matches nothing. The server reads every token file
  // again (rate limited) until a valid token appears. A stat can miss a same-size rewrite that keeps the mtime, so
  // every check reads the file content. Only the digest of a token is kept.
  let tokenSnapshot: TokenSnapshot | undefined;
  let loggedSharedSecrets: string | undefined;
  const sharedSecretGroups = (tokens: readonly TeamMemoryResolvedBearerToken[]) => {
    const secrets = new Map<string, string[]>();
    for (const token of tokens) {
      if (token.digest === undefined) continue;
      const labels = secrets.get(token.digest) ?? [];
      labels.push(token.label);
      secrets.set(token.digest, labels);
    }
    const groups: string[] = [];
    for (const labels of secrets.values()) {
      if (labels.length < 2) continue;
      groups.push(EffectArray.join(labels, ' and '));
    }
    return EffectArray.join(groups, '\n');
  };
  const tokenKey = (tokens: readonly TeamMemoryBearerToken[]) =>
    EffectArray.join(
      EffectArray.map(tokens, token => `${token.label}\n${token.tokenFile}\n${token.writes}`),
      '\n',
    );
  const readTokens = (tokens: readonly TeamMemoryBearerToken[], now: number) =>
    Effect.gen(function* () {
      const resolved: TeamMemoryResolvedBearerToken[] = [];
      for (const token of tokens) {
        const text = yield* Effect.option(fs.readFileString(token.tokenFile));
        const trimmed = Option.isSome(text) ? EffectString.trim(text.value) : '';
        resolved.push({
          digest: trimmed.length === 0 ? undefined : sha256HexSync(trimmed),
          label: token.label,
          writes: token.writes,
        });
      }
      return {checkedAt: now, key: tokenKey(tokens), tokens: resolved};
    });
  const bearerTokens = Effect.gen(function* () {
    const tokens = configuredBearerTokens(yield* current);
    const now = yield* Clock.currentTimeMillis;
    const key = tokenKey(tokens);
    if (
      tokenSnapshot !== undefined &&
      tokenSnapshot.key === key &&
      now - tokenSnapshot.checkedAt < TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS
    )
      return tokenSnapshot.tokens;
    const previous = tokenSnapshot;
    tokenSnapshot = yield* readTokens(tokens, now);
    for (const token of tokenSnapshot.tokens) {
      const before = Option.getOrUndefined(
        EffectArray.findFirst(previous?.tokens ?? [], entry => entry.label === token.label),
      );
      if (before?.digest !== undefined && token.digest === undefined)
        yield* Console.error(
          `Team memory bearer token ${token.label} is missing, empty or unreadable; requests with that token get 401 until a valid token appears.`,
        );
    }
    const groups = sharedSecretGroups(tokenSnapshot.tokens);
    if (groups !== loggedSharedSecrets) {
      loggedSharedSecrets = groups;
      if (groups.length > 0)
        for (const group of EffectString.split('\n')(groups))
          yield* Console.error(
            `Team memory bearer tokens ${group} share one secret. Requests that present it use the least privilege.`,
          );
    }
    return tokenSnapshot.tokens;
  });
  // The webhook secret is read like the token: at most once per check interval, and again when the file changes.
  let webhook: SecretState | undefined;
  const githubWebhookSecret = Effect.gen(function* () {
    const file = (yield* current).githubWebhookSecretFile;
    const now = yield* Clock.currentTimeMillis;
    if (
      webhook !== undefined &&
      webhook.file === file &&
      now - webhook.checkedAt < TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS
    )
      return webhook.secret;
    const text = file === undefined ? Option.none() : yield* Effect.option(fs.readFileString(file));
    const trimmed = Option.isSome(text) ? EffectString.trim(text.value) : '';
    webhook = {checkedAt: now, file, secret: trimmed.length === 0 ? undefined : trimmed};
    return webhook.secret;
  });
  return {current, bearerTokens, githubWebhookSecret} satisfies TeamMemoryConfigSource;
});

export type TeamMemoryNotReadyReason =
  | 'readiness-check-failed'
  | 'reader-starting'
  | 'share-not-registered'
  | 'share-not-served'
  | 'share-not-writable'
  | 'share-root-missing'
  | 'token-unavailable';

/** Why the server is not ready. `reason` is a bounded code for `/readyz`; `detail` names paths and goes to stderr only. */
export interface TeamMemoryNotReady {
  readonly detail: string;
  readonly reason: TeamMemoryNotReadyReason;
}

/** Bounded warning codes `/readyz` reports next to a ready answer; the server still serves while one is set. */
export type TeamMemoryReadyWarning = 'embedding-model-unavailable';

/** How long the server waits before it provisions the core embedding model again after a failure. */
export const TEAM_MEMORY_EMBEDDING_RETRY_INTERVAL_MILLISECONDS = 60_000;

/**
 * Runs the embedding model provisioning of the data home once at start (R-SEMANTIC-RECALL). A failure does not stop the
 * server: recall serves lexical results, `/readyz` answers ready with a warning code, and a background fiber of the
 * scope provisions again after each retry interval until it succeeds, then clears the warning. A retry logs its cause
 * only when the text differs from the last logged one.
 */
export const makeTeamMemoryEmbeddingProvisioning = Effect.fnUntraced(function* <E, R>(
  provision: Effect.Effect<unknown, E, R>,
) {
  const unavailable = yield* Ref.make(false);
  const lastLogged = yield* Ref.make<string | undefined>(undefined);
  /** The failure text of one attempt, or undefined when provisioning succeeded. */
  const attempt = provision.pipe(
    Effect.as<string | undefined>(undefined),
    Effect.catchCause(cause => Effect.succeed<string | undefined>(Cause.pretty(cause))),
  );
  const seconds = TEAM_MEMORY_EMBEDDING_RETRY_INTERVAL_MILLISECONDS / 1000;
  const logFailure = (failure: string, prefix: string) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(lastLogged)) === failure) return;
      yield* Ref.set(lastLogged, failure);
      yield* Console.error(`${prefix} (${failure}).`);
    });
  /** One delayed attempt; true once provisioning succeeded. */
  const retryOnce = Effect.gen(function* () {
    yield* Effect.sleep(TEAM_MEMORY_EMBEDDING_RETRY_INTERVAL_MILLISECONDS);
    const failure = yield* attempt;
    if (failure === undefined) {
      yield* Ref.set(unavailable, false);
      yield* Console.error(
        'Team memory embedding model is installed and the warning is cleared; semantic results follow once the vector index for that model is built.',
      );
      return true;
    }
    yield* logFailure(failure, `Team memory still has no embedding model; the next retry is in ${seconds} s`);
    return false;
  });
  const retry = Effect.repeat(retryOnce, {until: installed => installed}).pipe(Effect.asVoid);
  const first = yield* attempt;
  if (first !== undefined) {
    yield* Ref.set(unavailable, true);
    yield* logFailure(
      first,
      `Team memory recall has no embedding model and serves lexical results; provisioning retries every ${seconds} s. Check the model bundled in the executable and the permissions of the data home disk`,
    );
    yield* Effect.forkScoped(retry);
  }
  const warnings = Effect.map(Ref.get(unavailable), (missing): ReadonlyArray<TeamMemoryReadyWarning> =>
    missing ? ['embedding-model-unavailable'] : [],
  );
  return {warnings};
});

/**
 * Checks that every configured share is registered, writable, has its local root on disk, and, with `served`, that
 * the writer serves it, which it does once its onboarding finished.
 */
export const teamMemoryShareReadiness = Effect.fnUntraced(function* (
  runtime: RuntimeConfig,
  config: TeamMemoryServerConfig,
  served?: (share: string) => boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const teams = (yield* readTeamsFile(runtime)).teams;
  for (const share of config.shares) {
    const team = teams[share.id];
    if (team === undefined)
      return {detail: `share ${share.id} is not in the share registry`, reason: 'share-not-registered'} as const;
    if (shareTeamAccess(team) !== 'read-write')
      return {detail: `share ${share.id} is registered read-only`, reason: 'share-not-writable'} as const;
    if (!(yield* fs.exists(team.worktree).pipe(Effect.orElseSucceed(() => false))))
      return {
        detail: `share ${share.id} local root ${team.worktree} is missing`,
        reason: 'share-root-missing',
      } as const;
    if (served !== undefined && !served(share.id))
      return {detail: `share ${share.id} is not served yet`, reason: 'share-not-served'} as const;
  }
  return undefined;
});

/** What a share accepts from remote agents, from the live config. */
export interface TeamMemorySharePolicy {
  readonly proposals: boolean;
  readonly writes: boolean;
}

/** The policy of each share of a request, by share ID. */
export type TeamMemorySharePolicies = Readonly<Record<string, TeamMemorySharePolicy>>;

const sharePolicy = (share: TeamMemoryShare): TeamMemorySharePolicy => ({
  proposals: share.remoteProposals === true,
  writes: share.remoteWrites === true,
});

/** The identity of a request with a configured bearer token: one shared gateway principal. The token label and its write flag travel with the request. */
export interface TeamMemoryRequestIdentity {
  readonly allowedShares: readonly string[];
  readonly client: {readonly name: string | undefined; readonly verified: false};
  readonly principal: 'gateway';
  /** What each share accepts from remote agents. */
  readonly policies: TeamMemorySharePolicies;
  /** The label of the bearer token that authorized this request. */
  readonly token: string;
  readonly writes: TeamMemoryTokenWrites;
}

/** The identity of a request with a personal token. It has the label and the rights of the person, never the subject. */
export interface TeamMemoryPersonIdentity {
  /** The shares that this person can read. */
  readonly allowedShares: readonly string[];
  readonly client: {readonly name: string | undefined; readonly verified: false};
  readonly handoffs: TeamMemoryHandoffRight;
  readonly label: string;
  readonly principal: 'person';
  /** What each share that this person can read accepts from remote agents. */
  readonly policies: TeamMemorySharePolicies;
  readonly rights: Readonly<Record<string, TeamMemoryShareRight>>;
}

/** The caller of a request: a group token or a verified person. */
export type TeamMemoryCallerIdentity = TeamMemoryPersonIdentity | TeamMemoryRequestIdentity;

const CLIENT_NAME_MAX_CHARACTERS = 128;

/** The client name that the gateway forwards. The server cannot verify it. */
const forwardedClient = (headers: Readonly<Record<string, string | undefined>>) => {
  const header = headers['x-forwarded-user-agent'];
  const forwarded = header === undefined ? undefined : EffectString.trim(header);
  return {
    name: forwarded ? EffectString.slice(0, CLIENT_NAME_MAX_CHARACTERS)(forwarded) : undefined,
    verified: false,
  } as const;
};

/** The identity of a verified person: only the shares of the live config for which the person has a right. */
export function teamMemoryPersonIdentity(
  config: TeamMemoryServerConfig,
  headers: Readonly<Record<string, string | undefined>>,
  person: Omit<TeamMemoryPerson, 'subject'>,
): TeamMemoryPersonIdentity {
  const policies: Record<string, TeamMemorySharePolicy> = {};
  const rights: Record<string, TeamMemoryShareRight> = {};
  for (const share of config.shares) {
    const right = Option.getOrUndefined(EffectRecord.get(person.shares, share.id));
    if (right === undefined) continue;
    rights[share.id] = right;
    policies[share.id] = sharePolicy(share);
  }
  return {
    allowedShares: EffectRecord.keys(rights),
    client: forwardedClient(headers),
    handoffs: person.handoffs,
    label: person.label,
    policies,
    principal: 'person',
    rights,
  };
}

export function teamMemoryRequestIdentity(
  config: TeamMemoryServerConfig,
  headers: Readonly<Record<string, string | undefined>>,
  token: {readonly label: string; readonly writes: TeamMemoryTokenWrites},
): TeamMemoryRequestIdentity {
  const policies: Record<string, TeamMemorySharePolicy> = {};
  for (const share of config.shares) policies[share.id] = sharePolicy(share);
  return {
    allowedShares: EffectArray.map(config.shares, share => share.id),
    client: forwardedClient(headers),
    policies,
    principal: 'gateway',
    token: token.label,
    writes: token.writes,
  };
}

/**
 * The `source_agent_client` value of a server write: the client name from `X-Forwarded-User-Agent`, else the name that
 * the caller passed, else `mcp`, with the prefix `unverified:`. No principal proves the client name. For a verified
 * person, `person:<label>;` comes first. A group token cannot make such a value, because its value always starts with
 * `unverified:`. The prefixes keep the share format: it is the same header with a marked value.
 */
export function teamMemorySourceAgentClient(identity: unknown, passed: string | undefined): string {
  const forwarded =
    Predicate.isObject(identity) && Predicate.isObject(identity.client) && typeof identity.client.name === 'string'
      ? identity.client.name
      : undefined;
  const name = EffectString.trim(
    EffectString.replace(
      /[^\x21-\x7e]+/gu,
      '-',
    )(EffectString.slice(0, CLIENT_NAME_MAX_CHARACTERS)(forwarded ?? passed ?? '')),
  );
  const client = `unverified:${name.length === 0 ? 'mcp' : name}`;
  const label = Predicate.isObject(identity) && identity.principal === 'person' ? safeLabel(identity.label) : undefined;
  return label === undefined ? client : `person:${label};${client}`;
}

/** The config onboarding pass runs this often, so a share added to the config file is served without a restart. */
export const TEAM_MEMORY_SHARE_ONBOARDING_INTERVAL_MILLISECONDS = 15_000;

/** The onboarding of one share, its clone and ingest included, gives up after this; the next pass tries again. */
export const TEAM_MEMORY_SHARE_ONBOARDING_TIMEOUT_MILLISECONDS = 10 * 60 * 1000;

/**
 * Git config of a server clone: an HTTPS transfer slower than 1000 bytes per second for 60 seconds fails, and an SSH
 * connection fails when it does not connect in 30 seconds or the remote does not answer keepalives for 60 seconds, so
 * a stalled remote cannot hold a share. SSH never prompts. It stays in the clone, so later fetches and pushes of the
 * writer get it too. `GIT_SSH_COMMAND` in the environment still wins over it.
 */
const SERVER_CLONE_CONFIG = [
  'http.lowSpeedLimit=1000',
  'http.lowSpeedTime=60',
  'core.sshCommand=ssh -o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4',
] as const;

/** What config onboarding needs from the writer. */
export interface TeamMemoryOnboardingTarget {
  readonly hasShare: (share: string) => boolean;
  readonly addShare: (share: {readonly id: string; readonly worktree: string}) => Effect.Effect<void>;
  readonly retainRefreshes: (configured: ReadonlySet<string>) => Effect.Effect<void>;
  /** The files of a new share clone that must not enter the store, because a purge removed them. */
  readonly refuseIngest?: (share: string) => NonNullable<ShareInitOptions['refuseIngest']>;
}

/**
 * Onboards one configured share that the writer does not serve yet. A share that is not in the share registry is
 * cloned from its configured `remote` first, as `threadnote share init` does, without a push; the writer pushes its
 * setup commit with the share backlog. An interrupted clone is recovered when it matches exactly. A store sync marker
 * is written before the clone and replaced only after the ingest, so an interrupted ingest makes the writer store
 * follow all of HEAD. The replacement makes the writer journal every memory file of the clone as one `remote` batch
 * before it serves the share, so readers that follow the change feed get them. A share that is registered already is
 * served as it is; the writer role journals its memory files the same way when readers may lack them (see
 * `requireShareJournal`). A share without a remote, a read-only share, or a failed clone is left out and reported by
 * readiness; the next pass tries it again. Concurrent onboardings pass one `registryLock` for the local registration
 * after the clone (the share registry update and the ingest): without it, two new shares overwrite each other's
 * registry entry. The clone itself runs outside the lock, so a stalled clone does not hold another share.
 */
export const onboardTeamMemoryShare = Effect.fnUntraced(function* (
  runtime: RuntimeConfig,
  share: TeamMemoryShare,
  writer: TeamMemoryOnboardingTarget,
  registryLock: Semaphore.Semaphore,
) {
  let team = (yield* readTeamsFile(runtime)).teams[share.id];
  if (team === undefined && share.remote !== undefined) {
    const remote = share.remote;
    const [{recoverShareInit, runShareInit}, {finishShareOnboarding, markShareOnboarding}] =
      yield* fromPromiseInterruptible(
        () => Promise.all([import('../share/admin.js'), import('./reconcile.js')]),
        cause => cause,
      ).pipe(Effect.orDie);
    const cloned = yield* Effect.gen(function* () {
      yield* markShareOnboarding(runtime.agentContextHome, share.id);
      const options = {
        cloneConfig: SERVER_CLONE_CONFIG,
        ignoreAttributes: true,
        push: false,
        ...(writer.refuseIngest === undefined ? {} : {refuseIngest: writer.refuseIngest(share.id)}),
        registryLock,
        setDefault: false,
        team: share.id,
      };
      if (!(yield* recoverShareInit(runtime, remote, options))) yield* runShareInit(runtime, remote, options);
      yield* finishShareOnboarding(runtime.agentContextHome, share.id);
      return true;
    }).pipe(
      Effect.catch(error =>
        Effect.gen(function* () {
          // The clone registers the share before it reads the files. The next pass tries to serve a registered share.
          if ((yield* readTeamsFile(runtime)).teams[share.id] === undefined) return yield* Effect.fail(error);
          // The error can end with a laptop command, which the server does not have.
          const [reason] = EffectString.split(errorMessage(error), ' Run threadnote');
          yield* Console.error(
            `Team memory share ${share.id} was cloned, but its setup did not finish: ${reason} The next pass tries to serve the share, and /healthz/shares names each file that stays out.`,
          );
          return false;
        }),
      ),
      catchLogged(`Team memory share ${share.id}: the clone of its remote failed.`, false),
    );
    if (!cloned) return;
    yield* Console.error(`Team memory share ${share.id} was cloned from its configured remote.`);
    team = (yield* readTeamsFile(runtime)).teams[share.id];
  }
  if (team === undefined || shareTeamAccess(team) !== 'read-write') return;
  yield* writer.addShare({id: share.id, worktree: team.worktree});
});

/**
 * Config onboarding. Each pass stops the refreshes of shares that left the config and starts the onboarding of each
 * configured share that the writer does not serve yet, in its own fiber in the caller scope with a time limit, so a
 * stalled clone never holds another share or the next pass. A share is not routed until its onboarding finishes. A
 * pass returns the fibers that it started. The command and the tool catalog do not change: tools resolve the shares
 * from the config on each call.
 */
export const makeTeamMemoryOnboarding = Effect.fnUntraced(function* (
  runtime: RuntimeConfig,
  writer: TeamMemoryOnboardingTarget,
) {
  const scope = yield* Effect.scope;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | Effect.Services<ReturnType<typeof onboardTeamMemoryShare>>
  >();
  const inFlight = new Set<string>();
  const registryLock = yield* Semaphore.make(1);
  return (config: TeamMemoryServerConfig) =>
    Effect.gen(function* () {
      yield* writer.retainRefreshes(new Set(EffectArray.map(config.shares, share => share.id)));
      const started: Fiber.Fiber<void, unknown>[] = [];
      for (const share of config.shares) {
        if (writer.hasShare(share.id) || inFlight.has(share.id)) continue;
        inFlight.add(share.id);
        const onboarding = onboardTeamMemoryShare(runtime, share, writer, registryLock).pipe(
          Effect.timeoutOrElse({
            duration: TEAM_MEMORY_SHARE_ONBOARDING_TIMEOUT_MILLISECONDS,
            orElse: () => Effect.logError(`Team memory share ${share.id}: the onboarding timed out.`),
          }),
          catchLogged(`Team memory share ${share.id}: the onboarding failed.`, undefined),
          Effect.ensuring(
            Effect.sync(() => {
              inFlight.delete(share.id);
            }),
          ),
          Effect.provideContext(services),
        );
        started.push(yield* Effect.forkIn(onboarding, scope));
      }
      return started;
    });
});
