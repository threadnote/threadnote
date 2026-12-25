import type {NativeAuthoringDocument} from '@threadnote/workflow-automations/authoring';
import {nativeRefusal} from '@threadnote/workflow-automations/gates';
import {Array as EffectArray, Effect, Schema} from 'effect';
import * as EffectRecord from 'effect/Record';
import {inspectNativeSourcePaths, nativeAuthoringSourceOrigins} from './authoring.js';
import {compactConfirmRetryNext} from './busy_refusal.js';

export const acceptedSourceSchema = Schema.Record(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
);

/**
 * A compact draft pins its source files, and they can change before the confirm. The intent hash does not cover them,
 * so the approval still holds. The refusal names each drifted file with its new hash; a confirm that accepts exactly
 * these hashes continues with the live source.
 */
export const confirmedCompactSource = Effect.fn('workflowAutomation.confirmedCompactSource')(function* <
  D extends NativeAuthoringDocument,
>(
  checkout: string,
  document: D,
  request: Readonly<Record<string, unknown>> & {
    readonly acceptedSource?: typeof acceptedSourceSchema.Type;
  },
) {
  const pinned = document.source;
  if (!pinned) return document;
  const live = yield* inspectNativeSourcePaths(
    checkout,
    EffectArray.map(pinned.files, file => file.path),
    nativeAuthoringSourceOrigins(document),
  );
  const hashes = new Map(EffectArray.map(pinned.files, file => [file.path, file.sha256] as const));
  const drifted = EffectArray.filter(live.files, file => hashes.get(file.path) !== file.sha256);
  if (drifted.length === 0) return document;
  if (EffectArray.every(drifted, file => request.acceptedSource?.[file.path] === file.sha256))
    return {...document, source: live};
  return yield* nativeRefusal(
    'source-drift',
    `These files changed since the draft: ${EffectArray.join(
      EffectArray.map(drifted, file => `${file.path} (sha256 ${file.sha256})`),
      ', ',
    )}. If the approved intent still fits them, call next; it repeats this confirm and accepts this exact content.`,
    {
      next: compactConfirmRetryNext({
        ...request,
        callerCwd: checkout,
        acceptedSource: EffectRecord.fromEntries(EffectArray.map(drifted, file => [file.path, file.sha256] as const)),
      }),
    },
  );
});
