import {Array as EffectArray, Effect, Option, String as EffectString} from 'effect';
import {createRemoteAccessTokenVerifier, parseBearerAccessToken} from '@threadnote/protocol/access-token';
import {fromPromiseInterruptible} from '@threadnote/platform/errors';
import {sha256HexSync} from '@threadnote/platform/sha256';
import type {TeamMemoryIdentityConfig, TeamMemoryPerson, TeamMemoryServerConfig} from './config.js';

/** The route of the OAuth protected resource metadata (RFC 9728). It needs no token. */
export const TEAM_MEMORY_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/** The path of the public MCP address, without a slash at the end: it comes after the well-known path. */
const publicPath = (identity: TeamMemoryIdentityConfig) =>
  EffectString.replace(/\/+$/u, '')(new URL(identity.publicUrl).pathname);

/** The metadata answers with and without the path of the MCP endpoint, as clients ask for both. */
export const isTeamMemoryResourceMetadataPath = (identity: TeamMemoryIdentityConfig, pathname: string) =>
  pathname === TEAM_MEMORY_RESOURCE_METADATA_PATH ||
  pathname === `${TEAM_MEMORY_RESOURCE_METADATA_PATH}${publicPath(identity)}`;

/** Tells an MCP client which issuer gives the tokens for this server. The addresses come only from the config. */
export const teamMemoryResourceMetadata = (identity: TeamMemoryIdentityConfig) => ({
  authorization_servers: [identity.issuer],
  bearer_methods_supported: ['header'],
  resource: identity.publicUrl,
});

/** The `WWW-Authenticate` value of a 401 answer; it names the metadata address when the config has `identity`. */
export const teamMemoryChallenge = (identity: TeamMemoryIdentityConfig | undefined) =>
  identity === undefined
    ? 'Bearer realm="threadnote"'
    : `Bearer realm="threadnote", resource_metadata="${new URL(identity.publicUrl).origin}${TEAM_MEMORY_RESOURCE_METADATA_PATH}${publicPath(identity)}"`;

/** A verified person: the configured rule, and the opaque key that binds a session to this person. */
export interface TeamMemoryVerifiedPerson {
  readonly person: Omit<TeamMemoryPerson, 'subject'>;
  readonly sessionOwner: string;
}

/**
 * The outcome of the check of a personal token. `unverified` covers each failure, also of the key service, so it never
 * gives access. `no-rule` is a correct token of a person that the config does not name.
 */
export type TeamMemoryPersonCheck =
  {readonly _tag: 'no-rule'} | {readonly _tag: 'unverified'} | ({readonly _tag: 'person'} & TeamMemoryVerifiedPerson);

/**
 * The server gets the public keys at most once in this time. When a fetch fails, each token that needs new keys is
 * refused at once until the time ends, so many requests cannot load a key service that is down.
 */
const KEY_FETCH_INTERVAL_SECONDS = 10;

type VerifyAccessToken = ReturnType<typeof createRemoteAccessTokenVerifier>;

/**
 * Verifies personal tokens against the identity of the live config. The verifier keeps the public keys of the issuer,
 * so it is made again only when the identity changes. The subject stays in this function: the result has the label.
 */
export const makeTeamMemoryPersonCheck = () => {
  let current: {readonly key: string; readonly verify: VerifyAccessToken} | undefined;
  const verifierOf = (identity: TeamMemoryIdentityConfig) => {
    const key = JSON.stringify([
      identity.issuer,
      identity.jwksUrl,
      identity.audience,
      identity.maxTokenLifetimeSeconds,
    ]);
    if (current?.key !== key)
      current = {
        key,
        verify: createRemoteAccessTokenVerifier({
          audience: identity.audience,
          issuer: identity.issuer,
          jwksUrl: new URL(identity.jwksUrl),
          maxLifetimeSeconds: identity.maxTokenLifetimeSeconds,
          minFetchIntervalSeconds: KEY_FETCH_INTERVAL_SECONDS,
        }),
      };
    return current.verify;
  };
  return (config: TeamMemoryServerConfig, authorization: string | undefined): Effect.Effect<TeamMemoryPersonCheck> => {
    const identity = config.identity;
    if (identity === undefined) return Effect.succeed({_tag: 'unverified'});
    return fromPromiseInterruptible(
      async () => await verifierOf(identity)(parseBearerAccessToken(authorization)),
      () => 'unverified' as const,
    ).pipe(
      Effect.map(({issuer, subject}): TeamMemoryPersonCheck => {
        const rule = Option.getOrUndefined(
          EffectArray.findFirst(config.people ?? [], person => person.subject === subject),
        );
        if (rule === undefined) return {_tag: 'no-rule'};
        return {
          _tag: 'person',
          person: {handoffs: rule.handoffs, label: rule.label, shares: rule.shares},
          sessionOwner: sha256HexSync(JSON.stringify([issuer, subject])),
        };
      }),
      Effect.orElseSucceed((): TeamMemoryPersonCheck => ({_tag: 'unverified'})),
    );
  };
};
