import {Array as EffectArray, Effect} from 'effect';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {MAX_RECALL_CODE_LINK_ANCHORS} from '@threadnote/recall/code_links';
import type {RecallEligibilityPolicy} from '@threadnote/recall/eligibility';
import {readRecallCodeLinks} from '@threadnote/recall/index';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {recallCodePathAnchor} from '../recall/code_refs.js';
import {deferRecallReadMaintenance} from '../recall/read_maintenance.js';
import {contextBriefMemoryEligibility, contextBriefMemoryUriScope} from './memory_evidence.js';

/**
 * The files of one worktree that an active memory cites, from the existing index only and with the access rules of a
 * recall. `complete` is false when a later check can find more, for example while the index is old. It fails when the
 * index cannot be read.
 */
export const findLinkedFiles = Effect.fn('contextBrief.findLinkedFiles')(function* (
  config: RuntimeConfig,
  worktreeRoot: string,
  paths: readonly string[],
) {
  const identity = yield* resolveRepositoryIdentity(worktreeRoot);
  let complete =
    (yield* deferRecallReadMaintenance(config, {
      kind: 'anchors',
      callerCwd: worktreeRoot,
      repositoryId: identity.repositoryId,
      worktreeId: identity.worktreeId,
      codeRefs: EffectArray.take(paths, MAX_RECALL_CODE_LINK_ANCHORS),
    })) === 'current';
  const incomplete = () => {
    complete = false;
  };
  const readLinks = Effect.fn('contextBrief.readFileLinks')(function* (
    wanted: readonly string[],
    eligibility?: RecallEligibilityPolicy,
  ) {
    const linked = new Set<string>();
    for (const batch of EffectArray.chunksOf(wanted, MAX_RECALL_CODE_LINK_ANCHORS)) {
      let open: readonly string[] = batch;
      // A memory gives a link to one of its files only, so the other files are without a link only after an empty read.
      while (open.length > 0) {
        const asked = open;
        const links = yield* readRecallCodeLinks(config, {
          allowedUriScopes: [contextBriefMemoryUriScope(config.user)],
          anchors: EffectArray.map(asked, path => recallCodePathAnchor(identity, path)),
          ...(eligibility === undefined ? {} : {eligibility}),
          includeInactive: false,
          onReadState: ({freshness}) => {
            if (freshness === 'stale') incomplete();
          },
          onSearchTruncated: incomplete,
        });
        if (links.length === 0) break;
        for (const {anchorOrdinal} of links) linked.add(asked[anchorOrdinal]);
        open = EffectArray.filter(asked, path => !linked.has(path));
      }
    }
    return linked;
  });
  // The projects of the caller need more Git commands, and most files have no link for any project.
  const cited = yield* readLinks(paths);
  if (cited.size === 0) return {complete, linked: cited};
  const {policy} = yield* contextBriefMemoryEligibility(config, {callerCwd: worktreeRoot, kind: 'repository'}, '');
  const linked = yield* readLinks([...cited], policy);
  return {complete, linked};
});
