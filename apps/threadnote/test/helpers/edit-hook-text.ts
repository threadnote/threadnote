import {Array as EffectArray} from 'effect';
import type {ContextBriefV1} from '@threadnote/context/types';
import type {MemoryRecord} from '@threadnote/memory/document';
import {classifyCodeBriefEditDelivery} from '@threadnote/threadnote/context_brief/edit_hook';
import {describeEditNote, renderEditText} from '@threadnote/threadnote/context_brief/edit_note_text';

/** A stored note with topic maintenance: the hook shows the text of the brief for it, not its body. */
const enrolled: MemoryRecord = {
  body: 'Stored body.',
  content: '',
  headerTitle: 'MEMORY',
  metadata: {
    kind: 'durable',
    sourceAgentClient: 'test',
    status: 'active',
    timestamp: '2026-12-23T10:00:00.000Z',
    topicMaintenanceError: 'invalid',
  },
  uri: 'threadnote://user/me/memories/durable/projects/p/stored-topic.md',
};

/** The hook text for a brief, with the text that the brief kept. */
export const briefEditText = (brief: ContextBriefV1) =>
  renderEditText({
    full: true,
    notes: EffectArray.map(classifyCodeBriefEditDelivery(brief).memories, memory => describeEditNote(memory, enrolled)),
    reverts: [],
  });
