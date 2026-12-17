import type {ContextBriefCitationValidationReceiptV2} from '../types.js';

const VALIDATION_CACHE_LIMIT = 512;
const validationReceiptCache = new Map<string, ContextBriefCitationValidationReceiptV2>();

export function validationCacheKey(
  repositoryId: string,
  worktreeId: string,
  snapshotId: string,
  citationId: string,
): string {
  return `${repositoryId}\u0000${worktreeId}\u0000${snapshotId}\u0000${citationId}`;
}

export function validationCacheGet(key: string): ContextBriefCitationValidationReceiptV2 | undefined {
  const cached = validationReceiptCache.get(key);
  if (cached === undefined) return undefined;
  validationReceiptCache.delete(key);
  validationReceiptCache.set(key, cached);
  return cached;
}

export function validationCacheSet(key: string, receipt: ContextBriefCitationValidationReceiptV2): void {
  validationReceiptCache.delete(key);
  validationReceiptCache.set(key, receipt);
  while (validationReceiptCache.size > VALIDATION_CACHE_LIMIT) {
    const oldest = validationReceiptCache.keys().next().value;
    if (oldest === undefined) break;
    validationReceiptCache.delete(oldest);
  }
}
