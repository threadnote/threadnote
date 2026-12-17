// Puts the note of an earlier session into the home of a follow-up run (memory/PROTOCOL.md).
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {Slot} from './agent.ts';
import {fail, run} from './common.ts';

export const NOTE_STORES = ['native', 'threadnote', 'prompt'] as const;
export type NoteStore = (typeof NOTE_STORES)[number];

/** The store `prompt` gives the note with the task, so the agent certainly sees it: the highest value a note can have. */
export function promptWithNote(prompt: string, noteFile: string): string {
  return `${prompt}\n# Note from an earlier session in this repository\n\n${readFileSync(noteFile, 'utf8').trim()}\n`;
}

/** The first line of a note file is its title; the rest is the text. `paths` are the files that the session changed. */
export async function storeNote(
  store: Exclude<NoteStore, 'prompt'>,
  noteFile: string,
  paths: readonly string[],
  slot: Slot,
  env: Record<string, string>,
): Promise<void> {
  const [first, ...rest] = readFileSync(noteFile, 'utf8').trim().split('\n');
  const title = first.replace(/^#+\s*/, '').trim();
  const text = rest.join('\n').trim();
  if (title === '' || text === '') fail(`${noteFile} needs a title line and a text`);
  const files = `Files: ${paths.join(', ')}`;
  if (store === 'native') {
    // The layout that Claude Code writes itself: an index that each session loads, and one file for each note.
    const dir = join(slot.home, '.claude', 'projects', slot.repo.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, 'MEMORY.md'), `- [${title}](earlier-session.md) — ${files}\n`);
    writeFileSync(
      join(dir, 'earlier-session.md'),
      `---\nname: earlier-session\ndescription: ${title}\nmetadata:\n  type: project\n---\n\n${text}\n\n${files}\n`,
    );
    return;
  }
  const args = ['remember', '--kind', 'durable', '--topic', 'earlier-session', '--cwd', slot.repo, '--project', 'repo'];
  const result = await run(
    [
      'threadnote',
      ...args,
      ...paths.flatMap(path => ['--code-ref', path]),
      '--text',
      `${title}\n\n${text}\n\n${files}`,
    ],
    {cwd: slot.repo, env: {...env, THREADNOTE_CALLER_CWD: slot.repo}},
  );
  if (result.exitCode !== 0) fail(`threadnote remember failed: ${(result.stderr || result.stdout).slice(-2000)}`);
}
