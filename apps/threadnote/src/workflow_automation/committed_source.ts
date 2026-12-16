import {Array as EffectArray, Effect} from 'effect';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';

/** Names one cited path by the business field that cites it; a long path is cut. */
export const sourcePathLabel = (origin: string | undefined, relative: string) =>
  `${origin ?? 'source path'} (${EffectArray.join([...relative].slice(0, 128), '') + (relative.length > 128 ? '…' : '')})`;

type SourceFiles = {readonly files: readonly {readonly path: string; readonly sha256: string}[]};
const maximumDriftLabels = 5;
/**
 * The cited files whose content differs, by their origin labels: the first five and a count of the rest. HEAD is
 * provenance only, so it is not drift.
 */
export const nativeSourceDrift = (pinned: SourceFiles, observed: SourceFiles, origins?: readonly string[]) => {
  const absentFrom = (files: SourceFiles['files']) => {
    const known = new Set(EffectArray.map(files, stableJson));
    return (file: SourceFiles['files'][number]) => !known.has(stableJson(file));
  };
  const drifts = absentFrom(observed.files);
  const changed = EffectArray.flatMap(pinned.files, (file, index) =>
    drifts(file) ? [sourcePathLabel(origins?.[index], file.path)] : [],
  );
  const labels = changed.length
    ? changed
    : EffectArray.map(EffectArray.filter(observed.files, absentFrom(pinned.files)), file =>
        sourcePathLabel(undefined, file.path),
      );
  if (labels.length === 0) return undefined;
  const listed = EffectArray.join(labels.slice(0, maximumDriftLabels), ', ');
  return labels.length > maximumDriftLabels ? `${listed} and ${labels.length - maximumDriftLabels} more` : listed;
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
