import {pipe, String as EffectString} from 'effect';
import {validatePortableSegment} from '@threadnote/store/resource-id';

/** The kind, project and topic of a memory file in a team share, or undefined for any other path. */
export function parseGitCanonicalSharePath(
  relativePath: string,
): {readonly kind: 'durable' | 'handoff'; readonly project: string; readonly topic: string} | undefined {
  const segments = pipe(relativePath, EffectString.split('/'));
  if (
    segments.length !== 4 ||
    !pipe(segments[3], effectOptionalString =>
      effectOptionalString == null ? undefined : pipe(effectOptionalString, EffectString.endsWith('.md')),
    )
  )
    return undefined;
  const topic = pipe(segments[3], EffectString.slice(0, -'.md'.length));
  try {
    const project = validatePortableSegment(segments[2]);
    const parsedTopic = validatePortableSegment(topic);
    if (segments[0] === 'durable' && segments[1] === 'projects') {
      return {kind: 'durable', project, topic: parsedTopic};
    }
    if (segments[0] === 'handoffs' && segments[1] === 'active') {
      return {kind: 'handoff', project, topic: parsedTopic};
    }
  } catch {
    return undefined;
  }
  return undefined;
}
