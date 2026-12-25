import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import type {ContextBriefNavigationV1} from '@threadnote/context/navigation/lane';
import type {ContextBriefV1} from '@threadnote/context/types';
import {parseMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {localUserMemoriesRoot} from '@threadnote/memory/local-path';
import {runCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {nameKey, noteFileName, uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {withoutInvisibleCharacters} from '../text/invisible.js';
import {resolveWorkspaceRepoName, shellQuote} from '../utils.js';
import {cloneOf} from './handoff_retirement.js';
import {normalizeOptionalMetadata} from './migrations.js';
import {shownName, type NoteName} from './note_address.js';
import {REPOSITORY_KINDS} from './project_default.js';
import {
  hasProjectNotes,
  noteAddress,
  projectNoteFiles,
  projectNoteFolders,
  readNoteHead,
  type ProjectNoteFolder,
} from './project_folders.js';
import type {resolveRecallScope} from './recall_scope.js';

/** Newest notes that are read for each project. The proof is the same in most notes of a project. */
const SAMPLE = 20;
const READ_CONCURRENCY = 16;

interface EarlierProject {
  readonly name: string;
  /** The address of a note there that has the name of the new note. */
  readonly sameNote?: string;
}

interface NoteOrigin {
  readonly commits: readonly string[];
  readonly metadata: MemoryMetadata;
  readonly repositories: readonly string[];
}

const projectOf = (folder: ProjectNoteFolder) => uriSegment(folder.project);

/** The commits that this clone has. Git must not fetch a commit that is absent. */
const knownCommits = Effect.fn('earlierProject.knownCommits')(function* (cwd: string, commits: readonly string[]) {
  if (commits.length === 0) return new Set<string>();
  const environment = (yield* SystemInfo).environment();
  const result = yield* runCommandEffect('git', ['-C', cwd, 'cat-file', '--batch-check'], {
    // An older Git ignores GIT_NO_LAZY_FETCH. Without an allowed protocol its fetch fails.
    env: {...environment, GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1'},
    input: new TextEncoder().encode(`${EffectArray.join(commits, '\n')}\n`),
    timeoutMs: 5_000,
  });
  return new Set(
    EffectArray.flatMap(EffectString.split('\n')(result.stdout), line => {
      const [id = '', type] = EffectString.split(' ')(line);
      return type === 'commit' ? [id] : [];
    }),
  );
});

/**
 * The project whose notes come from this repository, when the project of the caller has no notes. A repository that got
 * a new name on its host has a new project name, and its notes stay under the old one. The proof is a Git commit in a
 * note that this clone has, or a handoff that was written in this clone. An equal folder name is no proof. A fork or a
 * copy of a repository has the same commits, so this is not a proof of a rename: name the project, never show its notes.
 *
 * With `note`, a project that has notes gets an answer too, when the other project has a note with this name.
 *
 * Most projects have notes. So the names of the files come first, and Git runs only when they give no answer.
 */
const findEarlierProject = Effect.fn('earlierProject.find')(function* (
  config: RuntimeConfig,
  callerCwd: string,
  /** The projects that the call reads. Without them, it reads the repository of the caller. */
  named: readonly string[] | undefined,
  note?: NoteName,
) {
  const repositoryName = resolveWorkspaceRepoName({cwd: callerCwd, includeProcessCwd: false});
  const known = named === undefined ? yield* repositoryName : undefined;
  const projects = named ?? (known === undefined ? [] : [known]);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* localUserMemoriesRoot(config);
  const folders = yield* projectNoteFolders(fs, path, root);
  const files = (folder: ProjectNoteFolder) => projectNoteFiles(fs, path, root, folder);
  const ownNames = new Set(EffectArray.map(projects, uriSegment));
  const others = EffectArray.filter(folders, folder => !ownNames.has(projectOf(folder)));
  let hasNotes = false;
  for (const folder of folders)
    if (!hasNotes && ownNames.has(projectOf(folder))) hasNotes = yield* hasProjectNotes(fs, path, root, folder);
  const sameNotes = new Map<string, string>();
  for (const folder of others) {
    if (note?.topic === undefined || folder.kind !== note.kind) continue;
    const name = noteFileName({kind: note.kind, project: folder.project, topic: note.topic});
    if (!(yield* fs.exists(path.join(root, ...folder.segments, name)))) continue;
    const uri = noteAddress(config.user, [...folder.segments, name]);
    if (uri !== undefined) sameNotes.set(projectOf(folder), uri);
  }
  const candidates = hasNotes ? EffectArray.filter(others, folder => sameNotes.has(projectOf(folder))) : others;
  if (candidates.length === 0) return undefined;
  const repository = known ?? (yield* repositoryName);
  // A call for another project is not about the notes of this repository.
  if (repository === undefined || !EffectArray.some(projects, project => nameKey(project) === nameKey(repository)))
    return undefined;

  const read = yield* Effect.forEach(
    EffectRecord.toEntries(EffectArray.groupBy(candidates, projectOf)),
    ([key, group]) =>
      Effect.gen(function* () {
        const notes = (yield* Effect.forEach(group, files)).flat();
        const newest = [...notes]
          .sort((left, right) => (right.modifiedAt?.getTime() ?? 0) - (left.modifiedAt?.getTime() ?? 0))
          .slice(0, SAMPLE);
        const origins = yield* Effect.forEach(
          newest,
          file =>
            readNoteHead(fs, file.path).pipe(
              Effect.map(text => (text === undefined ? undefined : parseMemoryDocument(key, text)?.metadata)),
              Effect.orElseSucceed(() => undefined),
            ),
          {concurrency: READ_CONCURRENCY},
        );
        return {key, origins: EffectArray.flatMap(origins, noteOrigin)};
      }),
    {concurrency: 4},
  );
  const origins = EffectArray.flatMap(read, item => item.origins);
  const [present, clone] = yield* Effect.all(
    [
      knownCommits(callerCwd, EffectArray.dedupe(EffectArray.flatMap(origins, origin => origin.commits))),
      cloneOf(callerCwd),
    ],
    {concurrency: 2},
  );
  // The old address of this repository. A commit of a deleted branch is absent, but its note has the same address.
  const addresses = new Set(
    EffectArray.flatMap(origins, ({metadata}) =>
      EffectArray.flatMap(metadata.codeCitations ?? [], citation =>
        present.has(citation.sourceCommit) ? [citation.repositoryId] : [],
      ),
    ),
  );
  const isFromHere = ({commits, metadata, repositories}: NoteOrigin) =>
    EffectArray.some(commits, commit => present.has(commit)) ||
    EffectArray.some(repositories, id => addresses.has(id)) ||
    // A folder can hold another clone now, so the handoff must be newer than the clone.
    (clone !== undefined &&
      metadata.sourceRepository === clone.id &&
      Date.parse(metadata.createdAt ?? metadata.timestamp) >= clone.createdAt);
  let best: {readonly count: number; readonly project: EarlierProject} | undefined;
  for (const {key, origins} of read) {
    const here = EffectArray.filter(origins, isFromHere);
    const name = here[0]?.metadata.project;
    // A file can be in the folder of another project.
    if (name === undefined || uriSegment(name) !== key || here.length <= (best?.count ?? 0)) continue;
    // One note from here does not make the project of another repository an earlier name of this one. A commit of a
    // deleted branch is absent too, so most of the notes need not have a proof.
    if (here.length * 3 <= origins.length) continue;
    const sameNote = sameNotes.get(key);
    best = {count: here.length, project: {name, ...(sameNote === undefined ? {} : {sameNote})}};
  }
  return best === undefined ? undefined : {...best.project, isOnly: !hasNotes, repository};
});

/** Where a note says that it comes from. Nothing for a note that does not say it. */
const noteOrigin = (metadata: MemoryMetadata | undefined): readonly NoteOrigin[] => {
  if (metadata === undefined || metadata.status !== 'active') return [];
  const citations = metadata.codeCitations ?? [];
  const commits = [
    ...(metadata.sourceCommit === undefined ? [] : [metadata.sourceCommit]),
    ...EffectArray.map(citations, citation => citation.sourceCommit),
  ];
  return commits.length === 0 && metadata.sourceRepository === undefined
    ? []
    : [{commits, metadata, repositories: EffectArray.map(citations, citation => citation.repositoryId)}];
};

const described = ({name}: EarlierProject) => `project ${shownName(name)} has notes from this clone or its Git history`;

/** A stored name can have the syntax of a shell. */
const projectOption = (name: string) => `--project ${shellQuote(withoutInvisibleCharacters(name))}`;

interface NoticeOptions {
  readonly callerCwd: string | undefined;
  readonly cli?: boolean;
  /** The projects that the call reads. Without them, it reads the repository of the caller. */
  readonly projects?: readonly string[];
}

/** The next step for a read of a repository whose project has no notes, or nothing. It never fails the read. */
export const earlierProjectNotice = Effect.fn('earlierProject.notice')(
  function* (config: RuntimeConfig, options: NoticeOptions) {
    const {callerCwd} = options;
    if (callerCwd === undefined) return undefined;
    const earlier = yield* findEarlierProject(config, callerCwd, options.projects);
    if (earlier === undefined) return undefined;
    const next = options.cli
      ? `use ${projectOption(earlier.name)} to read and to save notes`
      : `pass project: ${shownName(earlier.name)} to recall_context, context_brief and remember_context`;
    return `Project ${shownName(earlier.repository)} has no notes, but ${described(earlier)}. If this repository had that name before, ${next}.`;
  },
  Effect.catchDefect(Effect.fail),
  Effect.orElseSucceed(() => undefined),
);

/** The same for recall, when it reads the repository of the caller. */
export const recallEarlierProjectNotice = Effect.fn('earlierProject.recallNotice')(function* (
  config: RuntimeConfig,
  {eligibility, provenance}: Pick<Effect.Success<ReturnType<typeof resolveRecallScope>>, 'eligibility' | 'provenance'>,
  options: NoticeOptions,
) {
  if (provenance.reason !== 'workspace-checkout' && provenance.reason !== 'explicit-project') return undefined;
  if (eligibility.kind !== 'candidate-policy' || eligibility.projects.mode !== 'allow-projects-and-projectless')
    return undefined;
  return yield* earlierProjectNotice(config, {...options, projects: eligibility.projects.projects});
});

/** The same for a brief without memories. */
export const briefEarlierProjectNotice = Effect.fn('earlierProject.briefNotice')(function* (
  config: RuntimeConfig,
  options: Omit<NoticeOptions, 'projects'> & {readonly project?: string},
  brief: ContextBriefV1 | ContextBriefNavigationV1,
) {
  if (!('durableDecisions' in brief) || brief.durableDecisions.length > 0 || brief.activeHandoffs.length > 0)
    return undefined;
  const project = normalizeOptionalMetadata(options.project);
  return yield* earlierProjectNotice(config, {...options, ...(project === undefined ? {} : {projects: [project]})});
});

/**
 * The first note under the new name of a repository starts a second set of notes, and it ends the notice above. So a
 * save that names no project is refused then. Any other save is complete, and `text` goes with its receipt.
 */
export const earlierProjectOnSave = Effect.fn('earlierProject.onSave')(
  function* (
    config: RuntimeConfig,
    saved: NoteName & Partial<Pick<MemoryMetadata, 'status'>>,
    options: {
      readonly callerCwd?: string;
      readonly cli?: boolean;
      /** The project that the call names. */
      readonly project?: string;
      readonly replaceUri?: string;
    },
  ) {
    const {callerCwd, cli, replaceUri} = options;
    if (callerCwd === undefined || replaceUri !== undefined || saved.project === undefined) return undefined;
    if ((saved.status ?? 'active') !== 'active' || !REPOSITORY_KINDS.has(saved.kind)) return undefined;
    const earlier = yield* findEarlierProject(config, callerCwd, [saved.project], saved);
    if (earlier === undefined) return undefined;
    const {repository} = earlier;
    const same = earlier.sameNote === undefined ? '' : ` This topic is there: ${earlier.sameNote}.`;
    if (!earlier.isOnly || normalizeOptionalMetadata(options.project) !== undefined)
      return {
        isRefusal: false,
        text: `This note is in project ${shownName(repository)}, but ${described(earlier)}.${same} If this repository had that name before, keep all its notes in one project.`,
      };
    const withProject = (name: string) => (cli ? projectOption(name) : `project: ${shownName(name)}`);
    return {
      isRefusal: true,
      text:
        `Nothing was saved. The name of this repository is ${shownName(repository)}, but ${described(earlier)}.${same} ` +
        `If this repository had that name before, save again with ${withProject(earlier.name)}. ` +
        `If not, save again with ${withProject(repository)}.`,
    };
  },
  Effect.catchDefect(Effect.fail),
  Effect.orElseSucceed(() => undefined),
);
