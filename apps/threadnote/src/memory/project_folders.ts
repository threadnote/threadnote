import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {isSystemMemoryName} from '@threadnote/memory/local-path';
import {safeChildDirectoryNames, scanFilesWithinBoundary} from '@threadnote/platform/safe_scan';
import {canonicalResourceUri} from '@threadnote/store/resource-id';
import {uriSegment} from '@threadnote/store/resource-segment';

export type ProjectNoteKind = 'durable' | 'handoff' | 'incident';

/** A folder with the active notes of one project, personal or of a team. */
export interface ProjectNoteFolder {
  readonly kind: ProjectNoteKind;
  readonly project: string;
  /** The path segments under the memories root. */
  readonly segments: readonly string[];
}

const READ_HEAD_BYTES = 64 * 1_024;

const isNoteFile = (name: string) => !isSystemMemoryName(name) && EffectString.endsWith('.md')(name);

export const projectNoteFolders = Effect.fn('memory.projectNoteFolders')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
) {
  const teams = yield* safeChildDirectoryNames(fs, path.join(root, 'shared'), root);
  const locations: ReadonlyArray<{readonly kind: ProjectNoteKind; readonly parent: readonly string[]}> = [
    {kind: 'durable', parent: ['durable', 'projects']},
    {kind: 'handoff', parent: ['handoffs', 'active']},
    {kind: 'incident', parent: ['incidents', 'active']},
    ...EffectArray.map(
      EffectArray.filter(teams, team => !EffectString.startsWith('.')(team)),
      team => ({kind: 'durable' as const, parent: ['shared', team, 'durable', 'projects']}),
    ),
  ];
  const found = yield* Effect.forEach(
    locations,
    ({kind, parent}) =>
      safeChildDirectoryNames(fs, path.join(root, ...parent), root).pipe(
        Effect.map(names =>
          EffectArray.map(names, (project): ProjectNoteFolder => ({kind, project, segments: [...parent, project]})),
        ),
      ),
    {concurrency: 4},
  );
  return found.flat();
});

export const projectNoteFiles = (fs: FileSystem.FileSystem, path: Path.Path, root: string, folder: ProjectNoteFolder) =>
  scanFilesWithinBoundary(fs, path.join(root, ...folder.segments), root, {
    includeFile: (_, name) => isNoteFile(name),
    recursive: false,
  });

/** The same question as `projectNoteFiles`, without a look at each file. */
export const hasProjectNotes = (fs: FileSystem.FileSystem, path: Path.Path, root: string, folder: ProjectNoteFolder) =>
  fs.readDirectory(path.join(root, ...folder.segments)).pipe(Effect.map(names => EffectArray.some(names, isNoteFile)));

/** The address, built as recall builds it: encoded segments. A name that is not a portable segment is skipped. */
export function noteAddress(user: string, segments: readonly string[]): string | undefined {
  try {
    return canonicalResourceUri('user', [
      uriSegment(user),
      'memories',
      ...EffectArray.map(segments, segment => EffectString.normalize('NFC')(segment)),
    ]);
  } catch {
    return undefined;
  }
}

/** The first bytes of one file. A long note costs no more than a short one. */
export const readNoteHead = (fs: FileSystem.FileSystem, file: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(file, {flag: 'r'});
      const bytes = yield* handle.readAlloc(READ_HEAD_BYTES);
      return bytes._tag === 'Some' ? new TextDecoder().decode(bytes.value) : undefined;
    }),
  );
