import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Array as EffectArray, Option} from 'effect';
import {memoryRecordCallerContentHash} from '@threadnote/memory/content-hash';
import {parseMemoryDocument, type MemoryRecord} from '@threadnote/memory/document';
import type {MemoryReadResource, MemoryReadStructuredContent} from '@threadnote/memory/read/projection';

const MAXIMUM_ADDRESSES = 500;
const MAXIMUM_PAGED_READS = 20;

/**
 * The caller content hash without the code references. Threadnote adds deferred references after a save, and a save
 * already reports the references that it clears.
 */
export const servedNoteHash = (record: MemoryRecord): string =>
  memoryRecordCallerContentHash({...record, metadata: {...record.metadata, codeCitations: undefined}});

/** One save: the hash that this server knows for the replaced note, and the record of the text that the save stored. */
export interface ServedNoteWrite {
  readonly expected: string | undefined;
  /** True when this server gave or saved this content, also at another address. A publish moves a note. */
  readonly knows: (hash: string) => boolean;
  readonly stored: (uri: string, content: string) => void;
}

export type ServedNotes = ReturnType<typeof makeServedNotes>;

/** The notes that one local MCP server gave in full or saved. A replace of any other text is refused. */
export function makeServedNotes() {
  const hashes = new Map<string, string>();
  /** The replaced address of each operation without a verified result. */
  const unverified = new Map<string, string | undefined>();
  /** The bytes that were read from the start without a gap, by the hash of the whole text. */
  const pagedReads = new Map<string, number>();
  const recordPage = (sourceHash: string, start: number, end: number): number => {
    const before = pagedReads.get(sourceHash) ?? 0;
    const read = start <= before ? Math.max(before, end) : before;
    pagedReads.delete(sourceHash);
    pagedReads.set(sourceHash, read);
    if (pagedReads.size > MAXIMUM_PAGED_READS) pagedReads.delete(pagedReads.keys().next().value!);
    return read;
  };
  const set = (uris: readonly (string | undefined)[], hash: string): void => {
    for (const uri of uris) {
      if (uri === undefined) continue;
      hashes.delete(uri);
      hashes.set(uri, hash);
      if (hashes.size > MAXIMUM_ADDRESSES) hashes.delete(hashes.keys().next().value!);
    }
  };
  const recordWorkerSave = (result: CallToolResult, replaceUri: string | undefined): void => {
    const {contentHash, memoryUri, operationId} = result.structuredContent ?? {};
    if (result.isError === true || typeof operationId !== 'string') return;
    unverified.delete(operationId);
    // A handoff of the worker has no code references, so both hashes are equal.
    if (typeof memoryUri === 'string' && typeof contentHash === 'string') set([replaceUri, memoryUri], contentHash);
    else unverified.set(operationId, replaceUri);
  };
  return {
    set,
    /** An outline or a section is no complete read. Pages are one when all of the same text was read in order. */
    recordRead: (
      read: MemoryReadStructuredContent,
      resources: readonly MemoryReadResource[],
      canonical: readonly {readonly canonicalUri: string}[] = [],
    ): void => {
      if (read.mode !== 'content' || read.section !== undefined) return;
      const {contentBytes, offsetBytes, sourceHash, totalBytes} = read;
      if (
        offsetBytes !== undefined &&
        (sourceHash === undefined || recordPage(sourceHash, offsetBytes, offsetBytes + contentBytes) !== totalBytes)
      )
        return;
      for (const [index, {requestedUri, text, uri}] of resources.entries()) {
        const record = parseMemoryDocument(uri, text);
        // An identity address keeps the address of the note only in the canonical list.
        if (record !== undefined) set([requestedUri, uri, canonical[index]?.canonicalUri], servedNoteHash(record));
      }
    },
    /** `replaced` has the current address first, then the address that the caller gave. */
    forWrite: (replaced: readonly (string | undefined)[]): ServedNoteWrite => {
      const expected = Option.getOrUndefined(
        EffectArray.findFirst(replaced, uri => Option.fromUndefinedOr(hashes.get(uri ?? ''))),
      );
      return {
        expected,
        knows: hash => EffectArray.contains(hashes.values(), hash),
        stored: (uri, content) => {
          const record = parseMemoryDocument(uri, content);
          if (record !== undefined) set([...replaced, uri], servedNoteHash(record));
        },
      };
    },
    /**
     * The save worker stores a handoff in its own process. Without a verified result the old hash stays, because the
     * worker can still refuse the save, and a replace after that must be refused too.
     */
    recordWorkerSave,
    /** A slow save gets its result here. Only a save of this server counts: another agent wrote the other texts. */
    recordWorkerStatus: (result: CallToolResult): void => {
      const operationId = result.structuredContent?.operationId;
      if (typeof operationId === 'string' && unverified.has(operationId))
        recordWorkerSave(result, unverified.get(operationId));
    },
  };
}
