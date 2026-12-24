import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Array as EffectArray, Option} from 'effect';
import {applyPublicationScrubber} from '@threadnote/platform/scrubber';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {isInSharedNamespace} from '../share/index.js';

/**
 * One line for a saved personal note when a text of the caller looks like a credential. It names the kind and never the
 * value. The save succeeds, because the check can be wrong.
 */
export function credentialWarning(texts: readonly (string | undefined)[]): string | undefined {
  const kind = EffectArray.findFirst(texts, text =>
    Option.fromNullishOr(text === undefined ? undefined : applyPublicationScrubber(text, {redact: true}).blocker),
  );
  return Option.isNone(kind)
    ? undefined
    : `Warning: this note seems to contain a credential (${kind.value}). Threadnote stores the note as plain text, and agents that read it send it to their model provider. Replace the note with a text that names where the secret is kept.`;
}

/** Adds the warning to the result of a personal save. The handoff worker can have added it already. */
export function withCredentialWarning(
  config: RuntimeConfig,
  result: CallToolResult,
  texts: readonly (string | undefined)[],
): CallToolResult {
  const {memoryUri, state} = result.structuredContent ?? {};
  if (result.isError === true || state === 'pending' || typeof memoryUri !== 'string') return result;
  if (isInSharedNamespace(config, memoryUri)) return result;
  const text = credentialWarning(texts);
  return text === undefined || EffectArray.some(result.content, part => part.type === 'text' && part.text === text)
    ? result
    : {...result, content: [...result.content, {type: 'text', text}]};
}
