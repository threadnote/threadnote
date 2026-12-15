import {Array as EffectArray} from 'effect';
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
