import {Array as EffectArray, Effect, FileSystem, Order, Path, PlatformError} from 'effect';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {errorMessage} from '@threadnote/platform/errors';
import {recallIndexStatus, type RecallIndexStatus} from '@threadnote/recall/index';
import {readRecallIndexedUris} from '@threadnote/recall/index/read_policy';
import {recallSourceIsIntentionallyExcluded} from '@threadnote/recall/index/refresh';
import {isExcludedRecallUri, memoryFrontmatterField, memoryUriProjectSegment} from '@threadnote/recall/results';
import {threadnoteStorageLayout} from '@threadnote/store/layout';
import {canonicalResourceUri, parseResourceId} from '@threadnote/store/resource-id';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {uriSegment} from '@threadnote/workspace/manifest';
import type {DoctorCheck} from '../types.js';
import * as EffectString from 'effect/String';

const CONSISTENCY = 'memory project consistency';
const NOTE_FOLDERS: ReadonlySet<string | undefined> = new Set([
  'durable',
  'handoffs',
  'incidents',
  'preferences',
  'smoke',
]);
/** The full parse decides, but it costs too much CPU time for each of some thousand notes with the usual header. */
const USUAL_HEADER = /^(?:MEMORY|HANDOFF)\n(?:[^\n]+\n)*?kind: (?:durable|handoff|incident|preference|smoke)\n/u;

interface NoteFile {
  readonly path: string;
  readonly uri: string;
}

/**
 * One listing and one read of each note answer three questions: is the project of the header the project of the
 * folder, can the header be read, and does the lexical index know the file. The last two are silent when all is well.
 */
export const memoryFileDoctorChecks = Effect.fn('memory.fileDoctorChecks')(
  function* (config: RuntimeConfig, lexical: RecallIndexStatus) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = threadnoteStorageLayout(
      path,
      config.agentContextHome,
      config.account,
      uriSegment(config.user),
    ).userMemoriesRoot;
    if (!(yield* fs.exists(root))) {
      return [{detail: 'no memories directory yet', name: CONSISTENCY, status: 'ok'}] satisfies DoctorCheck[];
    }
    // Read the index before the files: a note that is saved during the check then changes the index generation.
    const indexed =
      lexical.ready && lexical.databasePath !== undefined
        ? yield* readRecallIndexedUris(lexical.databasePath).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    const notes = noteFiles(
      config,
      path,
      root,
      EffectArray.sort(yield* fs.readDirectory(root, {recursive: true}), Order.String),
    );
    const mismatches: string[] = [];
    const unreadable: string[] = [];
    let checked = 0;
    for (const note of notes) {
      const content = yield* fs.readFileString(note.path).pipe(
        Effect.catch(error => {
          if (PlatformError.isPlatformError(error) && error.reason._tag === 'PermissionDenied')
            unreadable.push(note.uri);
          return Effect.undefined;
        }),
      );
      if (content === undefined) continue;
      if (!USUAL_HEADER.test(content) && parseMemoryDocument(note.uri, content) === undefined)
        unreadable.push(note.uri);
      const pathProject = memoryUriProjectSegment(note.uri);
      if (!pathProject) continue;
      checked += 1;
      const frontProject = memoryFrontmatterField(content, 'project');
      if (frontProject && uriSegment(frontProject) !== pathProject) {
        mismatches.push(`${note.uri} (frontmatter "${frontProject}" vs path "${pathProject}")`);
      }
    }
    const unindexed =
      indexed === undefined ? [] : yield* unindexedNotes(config, root, notes, indexed, lexical.generation);
    return [
      mismatches.length === 0
        ? {detail: `${checked} project-scoped memories consistent`, name: CONSISTENCY, status: 'ok'}
        : {
            detail: `${mismatches.length} memory(ies) whose frontmatter project differs from their storage path: ${sample(mismatches)}`,
            name: CONSISTENCY,
            status: 'warn',
          },
      ...(unreadable.length === 0
        ? []
        : [
            {
              detail: `recall cannot find ${unreadable.length} note(s) because the file or its header cannot be read: ${sample(unreadable)}; correct the file below ${root} or restore it from a backup, then run \`threadnote repair\``,
              name: 'unreadable notes',
              status: 'warn' as const,
            },
          ]),
      ...(unindexed.length === 0
        ? []
        : [
            {
              detail: `recall cannot find ${unindexed.length} note file(s) that another program added: ${sample(unindexed)}; run \`threadnote repair\``,
              name: 'notes missing from the index',
              status: 'warn' as const,
            },
          ]),
    ] satisfies DoctorCheck[];
  },
  Effect.catch(cause =>
    Effect.succeed([{detail: errorMessage(cause), name: CONSISTENCY, status: 'warn'}] satisfies DoctorCheck[]),
  ),
);

function noteFiles(
  config: RuntimeConfig,
  path: Path.Path,
  root: string,
  entries: readonly string[],
): readonly NoteFile[] {
  const base = parseResourceId(`threadnote://user/${uriSegment(config.user)}/memories`);
  return EffectArray.flatMap(entries, entry => {
    if (!EffectString.endsWith('.md')(entry)) return [];
    // The index builds the address of a file in the same way.
    const segments = EffectArray.map(EffectString.split(path.sep)(entry), EffectString.normalize('NFC'));
    if (!NOTE_FOLDERS.has(segments[0] === 'shared' ? segments[2] : segments[0])) return [];
    if (EffectString.startsWith('.')(segments[segments.length - 1] ?? '')) return [];
    const uri = canonicalResourceUri(base.namespace, [...base.segments, ...segments]);
    return isExcludedRecallUri(uri) ? [] : [{path: path.join(root, entry), uri}];
  });
}

const unindexedNotes = Effect.fn('memory.unindexedNotes')(function* (
  config: RuntimeConfig,
  root: string,
  notes: readonly NoteFile[],
  indexed: ReadonlySet<string>,
  generation: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absent = EffectArray.filter(
    notes,
    note => !indexed.has(note.uri) && !recallSourceIsIntentionallyExcluded(config, path, false, note.uri, note.path),
  );
  if (absent.length === 0) return [];
  const realRoot = yield* fs.realPath(root);
  // The index refuses a symbolic link, so a repair would not add one.
  const files = yield* Effect.filter(absent, note =>
    Effect.gen(function* () {
      const expected = path.join(realRoot, path.relative(root, note.path));
      return (yield* fs.realPath(note.path)) === expected && (yield* fs.stat(note.path)).type === 'File';
    }).pipe(Effect.orElseSucceed(() => false)),
  );
  const current = yield* recallIndexStatus(config);
  return current.ready && current.generation === generation ? EffectArray.map(files, note => note.uri) : [];
});

function sample(values: readonly string[]): string {
  const extra = values.length - 3;
  return `${EffectArray.join(values.slice(0, 3), '; ')}${extra > 0 ? `, +${extra} more` : ''}`;
}
