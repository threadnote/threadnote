import {Array as EffectArray} from 'effect';
import {uriSegment} from '@threadnote/workspace/manifest';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {isMemoryId, memoryIdentityAlias, memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {isWorkflowRunArtifact} from '@threadnote/memory/workflow-record';
import {classifyMemoryIdentityCandidates} from '@threadnote/recall/memory/identity';
import {loadRecallMemoryIdentities} from '@threadnote/recall/index';
import {parseResourceId} from '@threadnote/store/resource-id';
import type {ScrubberResult} from '@threadnote/platform/scrubber';
import type {ShareRuntime} from '../types.js';
import {hasAuthoringTrailer} from '../workflow_automation/authoring_trailer.js';
import {Effect} from 'effect';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

/** Publication accepts only active personal durable memories, regardless of entry point. */
export function sharePublishEligibilityError(
  config: ShareRuntime,
  sourceUri: string,
  content: string,
): string | undefined {
  const prefix = `threadnote://user/${uriSegment(config.user)}/memories/durable/projects/`;
  const resource = parseResourceId(sourceUri);
  const record = parseMemoryDocument(sourceUri, content);
  if (record?.metadata.topicMaintenance !== undefined || record?.metadata.topicMaintenanceError !== undefined)
    return `Refusing to publish ${sourceUri}: enrolled topics require the reviewed existing-target Git proposal path; generic publication cannot project their provenance.`;
  if (record !== undefined && hasAuthoringTrailer(record.body))
    return `Refusing to publish ${sourceUri}: it is a workflow authoring artifact, and moving it breaks its run. Share the approved plan with workflow_task_author command: share.`;
  if (record !== undefined && isWorkflowRunArtifact(record.metadata))
    return `Refusing to publish ${sourceUri}: a workflow run owns this artifact, and moving it breaks the run. Use the run's own workflow tools.`;
  if (
    resource.anchor === undefined &&
    Effect2.pipe(resource.canonicalUri, EffectString.startsWith(prefix)) &&
    Effect2.pipe(resource.canonicalUri, EffectString.slice(prefix.length), EffectString.endsWith('.md')) &&
    record?.headerTitle === 'MEMORY' &&
    record.metadata.kind === 'durable' &&
    record.metadata.status === 'active'
  ) {
    return undefined;
  }
  return `Refusing to publish ${sourceUri}: only active personal durable memories under durable/projects can be shared.`;
}

/**
 * What stops a publish, where it is, and what helps. It never has the value. The line counts from the first line of the
 * note text, because the header that Threadnote stores before it is not the text of the user. `redactOption` replaces
 * local paths only, so the text names it only for a path.
 */
export const publicationBlocker = (content: string, scrub: ScrubberResult, redactOption: string): string => {
  const {line, redactable} = scrub.blockedAt ?? {line: 0, redactable: false};
  const isBlank = (text: string): boolean => Effect2.pipe(text, EffectString.trim) === '';
  const [blankLines, rest] = EffectArray.span(Effect2.pipe(content, EffectString.split('\n')), isBlank);
  const separatorLine = blankLines.length + EffectArray.takeWhile(rest, text => !isBlank(text)).length + 1;
  const place = line > separatorLine ? `line ${line - separatorLine} of the note text` : 'the header of the note';
  return (
    `${scrub.blocker} in ${place}. ` +
    (redactable
      ? `Remove the path, or pass ${redactOption} to replace each local path.`
      : 'Remove the value. The note can name the place where it is kept.')
  );
};

/**
 * The refusal when the team already has a note at the address, or the same note at its second address. The shared note
 * can be a different one, so the text never offers to forget it. `save` is how this caller replaces a stored note.
 */
export const existingSharedNoteRefusal = (
  sourceUri: string,
  sharedUri: string,
  save: {readonly over: string; readonly withNewTopic: string},
): string =>
  `Refusing to publish ${sourceUri}: ${sharedUri} already exists. Read it first. ` +
  `If your note is about something else, save it with another topic (${save.withNewTopic} ${sourceUri}), then publish the new address. ` +
  `If it is the same note, save both texts as one (${save.over} ${sharedUri}), then remove your personal copy (threadnote forget ${sourceUri}). ` +
  `Do not forget the shared note: a teammate can have written it.`;

/** A stable alias is portable only when its target is active in the destination team. */
export const sharePublishRelationWarnings = Effect.fn('share.relationWarnings')(function* (
  config: ShareRuntime,
  sourceUri: string,
  publishedContent: string,
  team: string,
) {
  const relations = parseMemoryDocument(sourceUri, publishedContent)?.metadata.relations ?? [];
  const memoryIds = [
    ...new Set(
      EffectArray.flatMap(relations, (relation, __effectArrayIndex) => {
        if (!(__effectArrayIndex in relations)) return [];
        const memoryId = memoryIdFromIdentityAlias(relation.uri);
        return memoryId === undefined ? [] : [memoryId];
      }),
    ),
  ];
  if (memoryIds.length === 0) return [];
  const scope = `threadnote://user/${uriSegment(config.user)}/memories/shared/${uriSegment(team)}/durable/projects`;
  const candidates = yield* loadRecallMemoryIdentities(config, {
    allowedUriScopes: [scope],
    memoryIds,
    validateNow: true,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (candidates === undefined) {
    return ['PREVIEW WARNING: relation target availability in the destination team could not be verified.'];
  }
  return EffectArray.flatMap(memoryIds, memoryId => {
    const resolution = classifyMemoryIdentityCandidates(candidates, memoryId, [scope]);
    return resolution.state === 'resolved'
      ? []
      : [`PREVIEW WARNING: relation threadnote://memory/${memoryId} is ${resolution.state} in team ${team}.`];
  });
});

/** The link that works for each member, and the links in the text that only the author can open. */
export function sharePublicationLinkLines(targetUri: string, publishedContent: string): readonly string[] {
  const record = parseMemoryDocument(targetUri, publishedContent);
  const memoryId = record?.metadata.memoryId;
  const addresses = EffectString.matchAll(
    /\bthreadnote:\/\/user\/[^/\s]+\/memories\/(?!shared\/)[^\s)\]}>"'`,]*[^\s)\]}>"'`,.;:]/gu,
  )(record?.body ?? '');
  const personal = new Set(EffectArray.map(EffectArray.fromIterable(addresses), match => match[0]));
  return [
    ...(memoryId === undefined || !isMemoryId(memoryId)
      ? []
      : [`Link for teammates: ${memoryIdentityAlias(memoryId)}`]),
    ...(personal.size === 0
      ? []
      : [
          `Warning: teammates cannot open these personal addresses in the text: ${EffectArray.join([...personal], ', ')}`,
        ]),
  ];
}
