import * as EffectString from 'effect/String';
import * as Effect from 'effect';

/** Records that dev-cycle workflows write have a `workflow-` file name. */
export const WORKFLOW_NAME_PREFIX = 'workflow-';

const ARCHITECTURE_CLOSEOUT_NAME = /-architecture(?:-v\d+)?\.md$/u;

/**
 * Whether Threadnote itself generated this record for a workflow. Such records are most of a large store and are never
 * a note of the user. A user note can have a `workflow-` name too, but another agent client wrote it. The closeout
 * `workflow-...-architecture.md` has real text and is a normal memory.
 */
export function isGeneratedWorkflowRecord(input: {readonly name: string; readonly sourceAgentClient: string}): boolean {
  return (
    Effect.pipe(input.name, EffectString.startsWith(WORKFLOW_NAME_PREFIX)) &&
    input.sourceAgentClient === 'threadnote' &&
    !ARCHITECTURE_CLOSEOUT_NAME.test(input.name)
  );
}
