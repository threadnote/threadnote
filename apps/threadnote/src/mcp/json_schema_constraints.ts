import {Array as EffectArray, Schema} from 'effect';
import * as EffectRecord from 'effect/Record';

const isJsonRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

export function flattenJsonSchemaConstraints(value: unknown): unknown {
  if (EffectArray.isArray(value)) return EffectArray.map(value, flattenJsonSchemaConstraints);
  if (!isJsonRecord(value)) return value;
  const output = EffectRecord.fromEntries(
    EffectArray.map(EffectRecord.toEntries(value), ([key, entry]) => [key, flattenJsonSchemaConstraints(entry)]),
  );
  const constraints = output.allOf;
  if (!EffectArray.isArray(constraints)) return output;
  const merged: Record<string, unknown> = {};
  for (const constraint of constraints) {
    if (!isJsonRecord(constraint)) return output;
    for (const [key, entry] of EffectRecord.toEntries(constraint)) {
      const hasPrevious = EffectRecord.has(merged, key) || EffectRecord.has(output, key);
      const previous = EffectRecord.has(merged, key) ? merged[key] : output[key];
      if (hasPrevious && JSON.stringify(previous) !== JSON.stringify(entry)) {
        if (
          (key === 'minimum' || key === 'maximum') &&
          typeof previous === 'number' &&
          Number.isFinite(previous) &&
          typeof entry === 'number' &&
          Number.isFinite(entry)
        ) {
          merged[key] = key === 'minimum' ? Math.max(previous, entry) : Math.min(previous, entry);
          continue;
        }
        return output;
      }
      merged[key] = entry;
    }
  }
  delete output.allOf;
  return Object.assign(output, merged);
}

/**
 * Removes redundant bytes from an advertised tool input schema. The advertised schema may be narrower than what a
 * handler accepts, never wider, so every advertised value stays valid:
 * - a value-or-array enum union advertises only its array form; the handler still accepts a single value;
 * - a single-branch `anyOf` collapses into its branch, and the default `additionalProperties: true` is dropped;
 * - the safe-integer `maximum` (2^53-1) is dropped, because JSON numbers above it are not exact anyway. This is an
 *   accepted risk: such a value is advertised as valid and the handler refuses it.
 */
export function compactAdvertisedJsonSchema(value: unknown): unknown {
  if (EffectArray.isArray(value)) return EffectArray.map(value, compactAdvertisedJsonSchema);
  if (!isJsonRecord(value)) return value;
  const output = EffectRecord.fromEntries(
    EffectArray.flatMap(EffectRecord.toEntries(value), ([key, entry]): Array<readonly [string, unknown]> =>
      (key === 'maximum' && entry === Number.MAX_SAFE_INTEGER) || (key === 'additionalProperties' && entry === true)
        ? []
        : [[key, compactAdvertisedJsonSchema(entry)]],
    ),
  );
  const branches = output.anyOf;
  if (EffectArray.isArray(branches) && branches.length === 1 && isJsonRecord(branches[0])) {
    const {anyOf: _single, ...rest} = output;
    return {...branches[0], ...rest};
  }
  if (!EffectArray.isArray(branches) || branches.length !== 2) return output;
  const [single, many] = branches;
  if (!isJsonRecord(single) || !isJsonRecord(many) || !isJsonRecord(many.items)) return output;
  if (single.enum === undefined || JSON.stringify(single) !== JSON.stringify(many.items)) return output;
  const {anyOf: _union, ...rest} = output;
  return {...many, ...rest};
}
