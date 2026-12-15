import {Array as EffectArray, Effect} from 'effect';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';

/** Names one cited path by the business field that cites it; a long path is cut. */
export const sourcePathLabel = (origin: string | undefined, relative: string) =>
  `${origin ?? 'source path'} (${EffectArray.join([...relative].slice(0, 128), '') + (relative.length > 128 ? '…' : '')})`;

type SourceFiles = {readonly files: readonly {readonly path: string; readonly sha256: string}[]};
/** The first cited file whose content differs, by its origin label. HEAD is provenance only, so it is not drift. */
export const nativeSourceDrift = (pinned: SourceFiles, observed: SourceFiles, origins?: readonly string[]) => {
  const differs = (a: SourceFiles, b: SourceFiles) =>
    EffectArray.findFirstIndex(
      a.files,
      file => !EffectArray.some(b.files, item => stableJson(item) === stableJson(file)),
    );
  const index = differs(pinned, observed);
  if (index._tag === 'Some') return sourcePathLabel(origins?.[index.value], pinned.files[index.value]?.path ?? '');
  const extra = differs(observed, pinned);
  return extra._tag === 'Some' ? sourcePathLabel(undefined, observed.files[extra.value]?.path ?? '') : undefined;
};

/**
 * Digests that Git can give one committed file in a checkout: the exact blob bytes, and the CRLF rendering of an
 * LF-only text blob. A missing or oversized blob proves nothing and has no digest.
 */
export const committedSourceDigests = Effect.fn('workflowAutomation.committedSourceDigests')(function* (
  checkout: string,
  head: string,
  sourcePath: string,
) {
  const none: readonly string[] = [];
  const blob = yield* runBinaryCommandEffect(
    'git',
    ['--no-optional-locks', '--no-replace-objects', '-C', checkout, 'show', `${head}:${sourcePath}`, '--'],
    {allowFailure: true, timeoutMs: 10_000, maxOutputBytes: 1_000_001, sensitiveOutput: true},
  ).pipe(Effect.orElseSucceed(() => undefined));
  if (!blob || blob.exitCode !== 0 || blob.stdout.byteLength > 1_000_000) return none;
  const raw = [sha256HexSync(blob.stdout)];
  let lineFeeds = 0;
  for (const byte of blob.stdout) {
    if (byte === 0 || byte === 13) return raw;
    if (byte === 10) lineFeeds++;
  }
  if (lineFeeds === 0 || blob.stdout.byteLength + lineFeeds > 1_000_000) return raw;
  const text = yield* Effect.try(() => new TextDecoder('utf-8', {fatal: true}).decode(blob.stdout)).pipe(Effect.option);
  if (text._tag === 'None') return raw;
  const crlf = new Uint8Array(blob.stdout.byteLength + lineFeeds);
  let position = 0;
  for (const byte of blob.stdout) {
    if (byte === 10) crlf[position++] = 13;
    crlf[position++] = byte;
  }
  return [...raw, sha256HexSync(crlf)];
});
