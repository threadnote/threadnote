import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {memoryActionCardFields} from '@threadnote/context/memory-evidence';
import type {MemoryMetadata} from '@threadnote/memory/document';

/** Without these two lines, a note has no action card. */
const NEEDED_LINES = ['Applies to', 'Invariant'] as const;

/** Names the missing lines of a stored durable note that cites code. The save itself never fails for this reason. */
export function withMissingNoteLineReceipt(
  result: CallToolResult,
  note: {
    readonly body: string;
    readonly codeRefCount: number;
    readonly hasOutcome: boolean;
    readonly kind: MemoryMetadata['kind'];
  },
): CallToolResult {
  const memoryUri = result.structuredContent?.memoryUri;
  if (
    result.isError === true ||
    typeof memoryUri !== 'string' ||
    note.kind !== 'durable' ||
    note.hasOutcome ||
    note.codeRefCount === 0
  )
    return result;
  const fields = memoryActionCardFields(note.body);
  const missing = EffectArray.filter(NEEDED_LINES, line => !fields.has(EffectString.toLowerCase(line)));
  if (missing.length === 0) return result;
  const names = EffectArray.join(
    EffectArray.map(missing, line => `"${line}:"`),
    ' and ',
  );
  return {
    ...result,
    content: [
      ...result.content,
      {
        type: 'text',
        text: `The note has no ${names} line; to add ${missing.length === 1 ? 'it' : 'them'}, save the note again with replaceUri: "${memoryUri}" and the same project, topic, codeRefs and relations.`,
      },
    ],
    structuredContent: {...result.structuredContent, missingNoteLines: missing},
  };
}
