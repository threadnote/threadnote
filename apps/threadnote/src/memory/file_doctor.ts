import {Array as EffectArray, Effect, FileSystem, Order, Path, Result} from 'effect';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {isSystemMemoryName} from '@threadnote/memory/local-path';
import {recallIndexStatus, type RecallIndexStatus} from '@threadnote/recall/index';
import {readRecallIndexedUris} from '@threadnote/recall/index/read_policy';
import {recallSourceIsIntentionallyExcluded} from '@threadnote/recall/index/refresh';
import {memoryFrontmatterField, memoryUriProjectSegment} from '@threadnote/recall/results';
import {threadnoteStorageLayout} from '@threadnote/store/layout';
import {canonicalResourceUri, parseResourceId} from '@threadnote/store/resource-id';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {uriSegment} from '@threadnote/workspace/manifest';
import type {DoctorCheck} from '../types.js';
import * as EffectString from 'effect/String';

const NOTE_FOLDERS: ReadonlySet<string | undefined> = new Set([
  'durable',
  'handoffs',
  'incidents',
  'preferences',
  'smoke',
]);

/** The full parse decides, but it costs too much CPU time for each of some thousand notes with the usual header. */
const USUAL_HEADER =
  /^(?:MEMORY|HANDOFF)\n(?:(?!kind:)[^\r\n]+\n)*kind: (?:durable|handoff|incident|preference|smoke)\n/u;

interface NoteFile {
  readonly path: string;
  readonly uri: string;
}

/**
 * One listing and one read of each note answer three questions: is the project of the header the project of the
 * folder, can the file be used, and does the lexical index know it. The last two are silent when all is well.
 */
export const memoryFileDoctorChecks = Effect.fn('memory.fileDoctorChecks')(function* (
  config: RuntimeConfig,
  lexical: RecallIndexStatus,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = threadnoteStorageLayout(
    path,
    config.agentContextHome,
    config.account,
    uriSegment(config.user),
  ).userMemoriesRoot;
  const name = 'memory project consistency';
  if (!(yield* fs.exists(root))) {
    return [{detail: 'no memories directory yet', name, status: 'ok'}] satisfies DoctorCheck[];
  }
  // Read the index before the files: a note that is saved during the check then changes the index generation.
  const indexed =
    lexical.ready && lexical.databasePath !== undefined
      ? yield* readRecallIndexedUris(lexical.databasePath).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const {badNames, notes} = noteFiles(
    config,
    path,
    root,
    EffectArray.sort(yield* fs.readDirectory(root, {recursive: true}), Order.String),
  );
  const mismatches: string[] = [];
  const damaged: NoteFile[] = [];
  const absent: NoteFile[] = [];
  let checked = 0;
  for (const note of notes) {
    const read = yield* Effect.result(fs.readFileString(note.path));
    if (Result.isFailure(read)) {
      if (read.failure.reason._tag === 'PermissionDenied') damaged.push(note);
      continue;
    }
    const content = read.success;
    if (!USUAL_HEADER.test(content) && parseMemoryDocument(note.uri, content) === undefined) damaged.push(note);
    else if (
      indexed?.has(note.uri) === false &&
      !recallSourceIsIntentionallyExcluded(config, path, false, note.uri, note.path)
    )
      absent.push(note);
    const pathProject = memoryUriProjectSegment(note.uri);
    if (!pathProject) continue;
    checked += 1;
    const frontProject = memoryFrontmatterField(content, 'project');
    if (frontProject && uriSegment(frontProject) !== pathProject) {
      mismatches.push(`${note.uri} (frontmatter "${frontProject}" vs path "${pathProject}")`);
    }
  }
  const realRoot = yield* fs.realPath(root);
  // The index refuses a symbolic link on purpose, so a link is not a note.
  const withoutLinks = (files: readonly NoteFile[]) =>
    Effect.filter(files, note =>
      fs.realPath(note.path).pipe(
        Effect.map(real => real === path.join(realRoot, path.relative(root, note.path))),
        Effect.orElseSucceed(() => false),
      ),
    ).pipe(Effect.map(EffectArray.map(note => note.uri)));
  const unusable = [...badNames, ...(yield* withoutLinks(damaged))];
  const missing = yield* withoutLinks(absent);
  const current = missing.length === 0 ? undefined : yield* recallIndexStatus(config);
  const checks: DoctorCheck[] = [
    mismatches.length === 0
      ? {detail: `${checked} project-scoped memories consistent`, name, status: 'ok'}
      : {
          detail: `${mismatches.length} memory(ies) whose frontmatter project differs from their storage path: ${sample(mismatches)}`,
          name,
          status: 'warn',
        },
  ];
  if (unusable.length > 0)
    checks.push({
      detail: `recall cannot find ${unusable.length} note(s) because the file name, the file or its header cannot be used: ${sample(unusable)}; below ${root}, rename a file with a bad name and correct or restore a damaged file, then run \`threadnote repair\``,
      name: 'unreadable notes',
      status: 'warn',
    });
  if (current?.ready === true && current.generation === lexical.generation)
    checks.push({
      detail: `recall cannot find ${missing.length} note file(s) that another program added: ${sample(missing)}; run \`threadnote repair\``,
      name: 'notes missing from the index',
      status: 'warn',
    });
  return checks;
});

/** A name that has no address stops each index scan, so its path stands for it in the report. */
function noteFiles(config: RuntimeConfig, path: Path.Path, root: string, entries: readonly string[]) {
  const base = parseResourceId(`threadnote://user/${uriSegment(config.user)}/memories`);
  const badNames: string[] = [];
  const notes: NoteFile[] = [];
  for (const entry of entries) {
    if (!EffectString.endsWith('.md')(entry)) continue;
    // The index builds the address of a file in the same way.
    const segments = EffectArray.map(EffectString.split(path.sep)(entry), EffectString.normalize('NFC'));
    if (!NOTE_FOLDERS.has(segments[0] === 'shared' ? segments[2] : segments[0])) continue;
    if (EffectArray.some(segments, isSystemMemoryName)) continue;
    const uri = Result.try(() => canonicalResourceUri(base.namespace, [...base.segments, ...segments]));
    if (Result.isFailure(uri)) badNames.push(entry);
    else notes.push({path: path.join(root, entry), uri: uri.success});
  }
  return {badNames, notes};
}

function sample(values: readonly string[]): string {
  const extra = values.length - 3;
  return `${EffectArray.join(values.slice(0, 3), '; ')}${extra > 0 ? `, +${extra} more` : ''}`;
}
