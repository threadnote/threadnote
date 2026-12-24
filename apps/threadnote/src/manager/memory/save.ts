import {topicMaintenanceReplacementError} from '@threadnote/memory/topic-maintenance';
import {
  memoryCodeCitationContentSharingBlocker,
  memoryCodeCitationSharingBlockerMessage,
} from '@threadnote/memory/code/citation-policy';
import {assertMemoryDocumentSchemaWritable, parseMemoryDocument} from '@threadnote/memory/document';
import {sharedMemoryUriParts} from '../../share/index.js';
import {applyPublicationScrubber} from '@threadnote/platform/scrubber';
import {isNoteFileName, uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';
import {Array as EffectArray, DateTime, Option as EffectOption} from 'effect';

/** Fail-closed validation for Manager's exact raw shared-memory editor. */
export function assertManagerRawSharedMemorySave(
  config: RuntimeConfig,
  uri: string,
  existingContent: string,
  expectedContent: string | undefined,
  content: string,
): void {
  if (!expectedContent) {
    throw new Error('Raw shared memory saves require the original content returned by Manager. Reload and retry.');
  }
  if (existingContent !== expectedContent)
    throw new Error(`${uri} changed after it was opened in Manager. Reload and retry.`);
  assertManagerReviewedSupportUnchanged(uri, existingContent, content);
  assertMemoryDocumentSchemaWritable(existingContent);
  assertMemoryDocumentSchemaWritable(content);
  assertManagerRelationHeadersUnchanged(existingContent, content);
  assertManagerObsidianEvidenceUnchanged(existingContent, content);
  assertManagerSourceEvidenceUnchanged(existingContent, content);
  assertManagerMemoryIdentityUnchanged(uri, existingContent, content);
  const record = parseMemoryDocument(uri, content);
  if (!record) throw new Error('Raw shared memory content must be a valid Threadnote memory document.');
  const address = sharedMemoryUriParts(config, uri);
  const {kind, project, topic} = record.metadata;
  // The path has only a short form of the names, and a published or moved note keeps its own names in the header.
  if (
    address?.kind !== 'durable' ||
    record.headerTitle !== 'MEMORY' ||
    kind !== address.kind ||
    project === undefined ||
    topic === undefined ||
    uriSegment(project) !== address.project ||
    !isNoteFileName(`${address.topic}.md`, {kind, project, topic})
  ) {
    throw new Error('Raw shared memory metadata must match its canonical shared URI.');
  }
  const citationBlocker = memoryCodeCitationContentSharingBlocker(uri, content);
  if (citationBlocker) throw new Error(memoryCodeCitationSharingBlockerMessage(citationBlocker));
  const scrub = applyPublicationScrubber(content, {redact: false});
  if (scrub.blocker) {
    throw new Error(`Refusing to save shared memory ${uri}: possible ${scrub.blocker}.`);
  }
}

/** An edit in Manager is a change like any other, so `updated_at` moves with it. An unchanged text stays as it is. */
export const stampManagerMemoryUpdate = Effect.Effect.fn('manager.stampMemoryUpdate')(function* (
  content: string,
  expectedContent: string | undefined,
) {
  if (content === expectedContent) return content;
  return withMemoryUpdatedAt(content, DateTime.formatIso(yield* DateTime.now));
});

/** Sets the `updated_at` header line and keeps every other byte. */
function withMemoryUpdatedAt(content: string, updatedAt: string): string {
  // The header ends at the first blank line. `\r(?!\n)` keeps one CRLF from counting as two line ends.
  const boundary = /(?:\r\n|\n|\r(?!\n))[\t ]*(?:\r\n|\n|\r(?!\n))/u.exec(content);
  const end = boundary?.index ?? content.length;
  const header = Effect.pipe(content, EffectString.slice(0, end));
  const line = `updated_at: ${updatedAt}`;
  const existing = /^updated_at:[^\r\n]*/mu;
  const next = existing.test(header)
    ? Effect.pipe(header, EffectString.replace(existing, line))
    : // A new line goes directly after the title line and takes that line's ending.
      Effect.pipe(header, EffectString.replace(/\r\n|\n|\r/u, `$&${line}$&`));
  return next + Effect.pipe(content, EffectString.slice(end));
}

export function assertManagerRawPersonalMemorySave(
  uri: string,
  existingContent: string,
  expectedContent: string | undefined,
  content: string,
): void {
  if (expectedContent !== undefined && existingContent !== expectedContent) {
    throw new Error(`${uri} changed after it was opened in Manager. Reload and retry.`);
  }
  assertManagerReviewedSupportUnchanged(uri, existingContent, content);
  assertMemoryDocumentSchemaWritable(existingContent);
  assertMemoryDocumentSchemaWritable(content);
  assertManagerRelationHeadersUnchanged(existingContent, content);
  assertManagerObsidianEvidenceUnchanged(existingContent, content);
  assertManagerSourceEvidenceUnchanged(existingContent, content);
  assertManagerMemoryIdentityUnchanged(uri, existingContent, content);
  const record = parseMemoryDocument(uri, content);
  if (!record) throw new Error('Raw personal memory content must be a valid Threadnote memory document.');
  if ((record.metadata.citationErrors?.length ?? 0) > 0) {
    throw new Error('Malformed code citation metadata must be repaired or recaptured before saving.');
  }
}

function assertManagerObsidianEvidenceUnchanged(existingContent: string, content: string): void {
  const header = (value: string) =>
    EffectOption.getOrUndefined(
      EffectOption.map(
        EffectOption.fromNullishOr(
          // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Limited split and optional chaining preserve this header boundary.
          value.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n\n', 1)[0]?.split('\n'),
        ),
        __effectOptionalArrayReceiver =>
          EffectArray.filter(
            __effectOptionalArrayReceiver,
            __effectArrayValue => !!(line => /^\s*obsidian_evidence\s*:/u.test(line))(__effectArrayValue),
          ),
      ),
    ) ?? [];
  if (JSON.stringify(header(existingContent)) !== JSON.stringify(header(content))) {
    throw new Error(
      'Raw Manager saves cannot change Obsidian evidence identity. Derive a new memory from the exact synced note revision.',
    );
  }
}

function assertManagerSourceEvidenceUnchanged(existingContent: string, content: string): void {
  const header = (value: string) =>
    EffectOption.getOrUndefined(
      EffectOption.map(
        EffectOption.fromNullishOr(
          // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Limited split and optional chaining preserve this header boundary.
          value.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n\n', 1)[0]?.split('\n'),
        ),
        __effectOptionalArrayReceiver =>
          EffectArray.filter(
            __effectOptionalArrayReceiver,
            __effectArrayValue => !!(line => /^\s*source_evidence\s*:/u.test(line))(__effectArrayValue),
          ),
      ),
    ) ?? [];
  if (JSON.stringify(header(existingContent)) !== JSON.stringify(header(content))) {
    throw new Error(
      'Raw Manager saves cannot change source evidence identity. Derive a new memory from the exact synced source revision.',
    );
  }
}

function assertManagerRelationHeadersUnchanged(existingContent: string, content: string): void {
  if (JSON.stringify(relationHeaderLines(existingContent)) !== JSON.stringify(relationHeaderLines(content))) {
    throw new Error(
      'Raw Manager saves cannot change typed memory relations. Use remember_context or threadnote remember until the structured relation editor is available.',
    );
  }
}

function assertManagerMemoryIdentityUnchanged(uri: string, existingContent: string, content: string): void {
  const existingMemoryId = parseMemoryDocument(uri, existingContent)?.metadata.memoryId;
  const updatedMemoryId = parseMemoryDocument(uri, content)?.metadata.memoryId;
  if (existingMemoryId !== updatedMemoryId) {
    throw new Error(
      'Raw Manager saves cannot change stable memory_id. Use remember_context or threadnote remember for identity-safe replacement.',
    );
  }
}

function relationHeaderLines(content: string): readonly string[] {
  const lines = Effect.pipe(
    content,
    EffectString.replaceAll('\r\n', '\n'),
    EffectString.replaceAll('\r', '\n'),
    EffectString.split('\n'),
  );
  const headerEnd = EffectOption.getOrElse(
    EffectArray.findFirstIndex(lines, line => Effect.pipe(line, EffectString.trim) === ''),
    () => -1,
  );
  return EffectArray.filter(lines.slice(0, headerEnd === -1 ? lines.length : headerEnd), line =>
    Effect.pipe(line, EffectString.startsWith('relation:')),
  );
}

function assertManagerReviewedSupportUnchanged(uri: string, existingContent: string, content: string): void {
  const current = parseMemoryDocument(uri, existingContent);
  const next = parseMemoryDocument(uri, content);
  if (!current || !next) return;
  const error = topicMaintenanceReplacementError(current, next);
  if (error)
    throw new Error(
      `${error} Use context_maintenance_review with action=manual-preview, the exact uri and expectedContentHash, and the complete desiredBody before approving the returned preview.`,
    );
}
