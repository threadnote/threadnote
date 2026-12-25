import React, {useRef, useState} from 'react';
import {
  Button,
  MDXEditor,
  NESTED_EDITOR_UPDATED_COMMAND,
  activeEditor$,
  useCellValue,
  headingsPlugin,
  listsPlugin,
  quotePlugin,
  thematicBreakPlugin,
  linkPlugin,
  linkDialogPlugin,
  tablePlugin,
  codeBlockPlugin,
  codeMirrorPlugin,
  toolbarPlugin,
  UndoRedo,
  BoldItalicUnderlineToggles,
  BlockTypeSelect,
  ListsToggle,
  CreateLink,
  InsertTable,
  InsertCodeBlock,
  Separator,
} from '@mdxeditor/editor';
import * as Effect from 'effect';
import * as EffectString from 'effect/String';
import {memoryDocumentParts, replaceMemoryBody} from './library_model.js';
import {MEMORY_EDITOR_LANGUAGES} from './memory_editor_languages.js';
import {exactMarkdownOptions, markdownShortcuts, withStoredLineEnds} from './memory_editor_markdown.js';

/**
 * A save changes only what the user changed. The rich editor parses the text and writes it again, so it opens only
 * when that gives back the stored text. Any other text is edited as source.
 */
export function MemoryEditor({
  content,
  disabled,
  onChange,
}: {
  readonly content: string;
  readonly disabled: boolean;
  readonly onChange: (content: string) => void;
}): React.ReactElement {
  const [mode, setMode] = useState<'rich' | 'source' | 'source-only'>('rich');
  const {body} = memoryDocumentParts(content);
  const update = (next: string) => onChange(replaceMemoryBody(content, next));
  if (mode === 'rich')
    return (
      <RichEditor
        body={body}
        disabled={disabled}
        onChange={update}
        onSource={() => setMode('source')}
        onInexact={() => setMode('source-only')}
      />
    );
  return (
    <div className="memory-source-fallback">
      {mode === 'source-only' ? (
        <p role="status">The rich editor would change other parts of this text. Edit its Markdown source below.</p>
      ) : (
        <button type="button" disabled={disabled} onClick={() => setMode('rich')}>
          Rich text
        </button>
      )}
      <textarea
        aria-label="Memory Markdown source"
        disabled={disabled}
        value={Effect.pipe(body, EffectString.replace(/\r\n?/gu, '\n'))}
        onChange={event => update(withStoredLineEnds(body, event.target.value))}
        spellCheck={false}
      />
    </div>
  );
}

function RichEditor({
  body,
  disabled,
  onChange,
  onSource,
  onInexact,
}: {
  readonly body: string;
  readonly disabled: boolean;
  readonly onChange: (body: string) => void;
  readonly onSource: () => void;
  readonly onInexact: () => void;
}): React.ReactElement {
  const initial = useRef(body).current;
  return (
    <MDXEditor
      markdown={initial}
      readOnly={disabled}
      className="memory-rich-editor"
      contentEditableClassName="markdown-body"
      placeholder="What should your agents remember? Use Markdown shortcuts as you write."
      toMarkdownOptions={exactMarkdownOptions(initial)}
      onError={onInexact}
      onChange={(next, initialNormalize) => {
        // The editor reports a change before the first edit only when its output differs from the text it was given.
        if (initialNormalize) onInexact();
        // It also trims the text, so put the space around the text back.
        else onChange((/^\s*/u.exec(initial)?.[0] ?? '') + next + (/\S(\s*)$/u.exec(initial)?.[1] ?? ''));
      }}
      plugins={[
        headingsPlugin(),
        listsPlugin(),
        quotePlugin(),
        thematicBreakPlugin(),
        // Automatic links would write `[address](address)` for each web address when the note opens.
        linkPlugin({disableAutoLink: true}),
        linkDialogPlugin(),
        tablePlugin(),
        codeBlockPlugin({defaultCodeBlockLanguage: 'ts'}),
        codeMirrorPlugin({
          codeBlockLanguages: MEMORY_EDITOR_LANGUAGES,
        }),
        markdownShortcuts(),
        toolbarPlugin({
          toolbarContents: () => (
            <>
              <UndoRedo />
              <Separator />
              <BlockTypeSelect />
              <BoldItalicUnderlineToggles />
              <ListsToggle />
              <Separator />
              <CreateLink />
              <InsertTable />
              <InsertCodeBlock />
              <Separator />
              <SourceButton onSource={onSource} />
            </>
          ),
        }),
      ]}
    />
  );
}

function SourceButton({onSource}: {readonly onSource: () => void}): React.ReactElement {
  const editor = useCellValue(activeEditor$);
  return (
    <Button
      onClick={() => {
        // A table cell keeps its text to itself until this command.
        editor?.dispatchCommand(NESTED_EDITOR_UPDATED_COMMAND, undefined);
        onSource();
      }}
    >
      Markdown source
    </Button>
  );
}
