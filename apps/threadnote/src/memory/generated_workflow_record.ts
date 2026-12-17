import * as EffectString from 'effect/String';
import * as Effect from 'effect';

/**
 * Workflow records that Threadnote itself writes (dev-cycle state, plans, sources, indexes) are most of a large corpus
 * and are never a note of the user. This is the only place that tells them apart. Call it with the file name before a
 * read, and again with `sourceSessionId` after the read. The closeout `workflow-...-architecture.md` is never generated.
 * A name such as `workflow-save-lock-admission.md` is a normal note.
 */
const GENERATED_NAME =
  /^workflow-(?:[0-9a-f]{64}-.+|.+-(?:source|index|history|decisions?|overview|plan|plan-durable|state|handoff|lineage|current|target|spec|behavior|manifest|arch|phase(?:-[a-z0-9]+)*)(?:-[0-9a-f]{16}|-\d+)?(?:-v\d+)?)\.md$/u;
const ARCHITECTURE_CLOSEOUT_NAME = /^workflow-.+-architecture(?:-v\d+)?\.md$/u;
const NATIVE_SESSION_PREFIX = 'native-v1';

export function isGeneratedWorkflowRecord(input: {readonly name: string; readonly sourceSessionId?: string}): boolean {
  if (ARCHITECTURE_CLOSEOUT_NAME.test(input.name)) return false;
  return (
    GENERATED_NAME.test(input.name) ||
    Effect.pipe(input.sourceSessionId ?? '', EffectString.startsWith(NATIVE_SESSION_PREFIX))
  );
}

/** The closeout that stays listed; it has its own window so it never pushes out the notes of the user. */
export function isWorkflowArchitectureCloseout(name: string): boolean {
  return ARCHITECTURE_CLOSEOUT_NAME.test(name);
}
