import {Array as EffectArray} from 'effect';
import type {ContextBriefV1} from '@threadnote/context/types';
import {classifyCodeBriefEditDelivery} from '@threadnote/threadnote/context_brief/edit_hook';
import {describeEditNote, renderEditText} from '@threadnote/threadnote/context_brief/edit_note_text';

/** The hook text for a brief when the second read finds no stored note. */
export const briefEditText = (brief: ContextBriefV1) =>
  renderEditText({
    full: true,
    notes: EffectArray.map(classifyCodeBriefEditDelivery(brief).memories, memory =>
      describeEditNote(memory, undefined),
    ),
    reverts: [],
  });
