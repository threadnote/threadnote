import {pipe, String as EffectString} from 'effect';

/**
 * One form for the HTTPS, SSH, scp-style and file addresses of the same Git remote, without the user, the credential
 * and `.git` at the end. The host is in lowercase; the path keeps its case, except for a local path.
 */
export function normalizeGitRemoteUrl(value: string): string {
  const trimmed = pipe(value, EffectString.trim, EffectString.replaceAll('\\', '/'));
  if (!trimmed) return '';
  const stripped = pipe(trimmed, EffectString.replace(/\.git$/u, ''), EffectString.replace(/\/+$/u, ''));
  if (pipe(stripped, EffectString.startsWith('/')) || /^[A-Za-z]:\//u.test(stripped)) {
    return pipe(stripped, EffectString.toLowerCase);
  }
  const scp = /^[^:/]+@([^:]+):(.+)$/u.exec(stripped);
  if (scp && !pipe(stripped, EffectString.includes('://'))) {
    return `${pipe(scp[1], EffectString.toLowerCase)}/${pipe(scp[2], EffectString.replace(/^\/+/u, ''))}`;
  }
  try {
    const parsed = new URL(stripped);
    if (parsed.protocol === 'file:') {
      return pipe(decodeURIComponent(parsed.pathname), EffectString.replace(/\/+$/u, ''), EffectString.toLowerCase);
    }
    const host = pipe(parsed.hostname, EffectString.toLowerCase);
    const path = pipe(
      parsed.pathname,
      EffectString.replace(/^\/+/u, ''),
      EffectString.replace(/\/+$/u, ''),
      EffectString.replace(/\.git$/u, ''),
    );
    return path ? `${host}/${path}` : host;
  } catch {
    return pipe(stripped, EffectString.toLowerCase);
  }
}
