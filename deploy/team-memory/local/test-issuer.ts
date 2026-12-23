/**
 * The token issuer of the local team memory replica. It signs personal test tokens for any subject that asks, so it
 * must never run outside the replica. It keeps its key only in memory and needs no package.
 *
 *   GET  /jwks.json              the public key
 *   POST /token?subject=<name>   a token that is valid for 5 minutes, with the audience of `?audience=` if given
 */
const ISSUER = 'http://issuer:9000';
const AUDIENCE = 'threadnote-team-memory';
const LIFETIME_SECONDS = 300;

const algorithm = {hash: 'SHA-256', name: 'RSASSA-PKCS1-v1_5'};
const {privateKey, publicKey} = await crypto.subtle.generateKey(
  {...algorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1])},
  true,
  ['sign', 'verify'],
);
const kid = crypto.randomUUID();
const jwks = {keys: [{...(await crypto.subtle.exportKey('jwk', publicKey)), alg: 'RS256', kid, use: 'sig'}]};
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

const token = async (subject: string, audience: string) => {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: audience,
    email: `${subject}@mail.example.invalid`,
    exp: now + LIFETIME_SECONDS,
    iat: now,
    iss: ISSUER,
    jti: crypto.randomUUID(),
    sub: subject,
  };
  const input = `${encode({alg: 'RS256', kid, typ: 'at+jwt'})}.${encode(claims)}`;
  const signature = await crypto.subtle.sign(algorithm, privateKey, Buffer.from(input));
  return `${input}.${Buffer.from(signature).toString('base64url')}`;
};

const server = Bun.serve({
  fetch: async request => {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/jwks.json') return Response.json(jwks);
    const subject = url.searchParams.get('subject');
    if (request.method === 'POST' && url.pathname === '/token' && subject)
      return new Response(await token(subject, url.searchParams.get('audience') ?? AUDIENCE));
    return new Response('not found', {status: 404});
  },
  hostname: '0.0.0.0',
  port: Number(process.env.PORT ?? 9000),
});
console.log(`replica test issuer listens on port ${server.port}`);
export {};
