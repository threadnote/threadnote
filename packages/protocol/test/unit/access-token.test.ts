import {exportJWK, generateKeyPair, SignJWT} from 'jose';
import {describe, expect, it, vi} from 'vitest';
import {createAccessTokenVerifier, createRemoteAccessTokenVerifier} from '@threadnote/protocol/access-token';

const ISSUER = 'https://issuer.example.test';
const AUDIENCE = 'access-token-test';

describe('access token lifetime', () => {
  it('accepts at most 10 minutes by default, and at most the configured limit', async () => {
    const {privateKey, publicKey} = await generateKeyPair('RS256');
    const now = Math.floor(Date.now() / 1000);
    const token = (lifetimeSeconds: number, ageSeconds = 0) =>
      new SignJWT({
        aud: AUDIENCE,
        exp: now - ageSeconds + lifetimeSeconds,
        iat: now - ageSeconds,
        iss: ISSUER,
        sub: 'subject',
      })
        .setProtectedHeader({alg: 'RS256'})
        .sign(privateKey);
    const byDefault = createAccessTokenVerifier(publicKey, {audience: AUDIENCE, issuer: ISSUER});
    const oneHour = createAccessTokenVerifier(publicKey, {
      audience: AUDIENCE,
      issuer: ISSUER,
      maxLifetimeSeconds: 3600,
    });

    await expect(byDefault(await token(600))).resolves.toMatchObject({subject: 'subject'});
    await expect(byDefault(await token(660))).rejects.toMatchObject({reason: 'invalidLifetime'});
    await expect(oneHour(await token(3600, 1800))).resolves.toMatchObject({subject: 'subject'});
    await expect(oneHour(await token(3660))).rejects.toMatchObject({reason: 'invalidLifetime'});
  });
});

describe('remote key set', () => {
  it('starts no new fetch in the interval after a failed fetch, and works again after it', async () => {
    const {privateKey, publicKey} = await generateKeyPair('RS256');
    const jwk = {...(await exportJWK(publicKey)), alg: 'RS256', kid: 'key'};
    vi.useFakeTimers({toFake: ['Date', 'performance']});
    const answers = [new Response('', {status: 503}), Response.json({keys: [jwk]})];
    const fetchKeys = vi.fn(() => Promise.resolve(answers.shift() ?? new Response('', {status: 500})));
    vi.stubGlobal('fetch', fetchKeys);
    try {
      const verify = createRemoteAccessTokenVerifier({
        audience: AUDIENCE,
        issuer: ISSUER,
        jwksUrl: new URL(`${ISSUER}/jwks.json`),
        minFetchIntervalSeconds: 10,
      });
      const now = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({aud: AUDIENCE, exp: now + 300, iat: now, iss: ISSUER, sub: 'subject'})
        .setProtectedHeader({alg: 'RS256', kid: 'key'})
        .sign(privateKey);
      await expect(verify(token)).rejects.toMatchObject({reason: 'unverifiable'});
      // The interval has a monotonic clock, so a change of the system time does not end it.
      vi.setSystemTime(Date.now() + 60_000);
      await expect(verify(token)).rejects.toMatchObject({reason: 'unverifiable'});
      vi.setSystemTime(Date.now() - 60_000);
      vi.advanceTimersByTime(9999);
      await expect(verify(token)).rejects.toMatchObject({reason: 'unverifiable'});
      expect(fetchKeys).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      await expect(verify(token)).resolves.toMatchObject({subject: 'subject'});
      expect(fetchKeys).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
