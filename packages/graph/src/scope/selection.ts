import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import * as EffectString from 'effect/String';
import {
  CodeGraphScopeRoutingError,
  inferCodeGraphScopeRoute,
  resolveGitWorktreeRoot,
  type CodeGraphScopeRoute,
} from './routing.js';

/**
 * The choice of a graph project from paths in the request, for a directory that selects none of several projects.
 * It never prefers one of several projects that contain the paths.
 */

/** What the request named, with its text in a message. */
const EVIDENCE_SOURCES = {
  'changed-file': {one: 'changed file', many: 'changed files'},
  'code-ref': {one: 'code ref', many: 'code refs'},
  selector: {one: 'selector path', many: 'selector paths'},
  'task-path': {one: 'task path', many: 'paths in the task'},
  'text-match': {one: 'text match', many: 'text matches of the task'},
} as const;
export type CodeGraphScopeEvidenceSource = keyof typeof EVIDENCE_SOURCES;

/** The selected project and the first repository-relative path that decided it. The path is untrusted text. */
export interface CodeGraphScopeSelection {
  readonly project: string;
  readonly selectedFrom: CodeGraphScopeEvidenceSource;
  readonly path: string;
}

export interface CodeGraphScopeProject {
  readonly name: string;
  readonly roots: readonly string[];
}

const visible = (text: string) => EffectString.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�')(text);

/** Names a project that the request did not name itself, why it was selected, and how to choose another. */
export function renderCodeGraphScopeSelection({path, project, selectedFrom}: CodeGraphScopeSelection): string {
  return `Project: ${visible(project)} — selected from ${EVIDENCE_SOURCES[selectedFrom].one} ${visible(path)}; set project to use another.`;
}

/**
 * Assign each repository-relative path to the projects whose root is its nearest configured folder. `.` roots and
 * full-repository projects contain every path, so they are only in `wholeRepository` and never own a path here.
 */
export function codeGraphScopeOwners(projects: readonly CodeGraphScopeProject[], paths: readonly string[]) {
  const namesByRoot = new Map<string, Set<string>>();
  const wholeRepository: string[] = [];
  for (const project of projects) {
    const roots = EffectArray.map(project.roots, root => EffectArray.join(relativeSegments(root) ?? [], '/'));
    if (roots.length === 0 || roots.includes('')) wholeRepository.push(project.name);
    for (const root of roots)
      if (root !== '') namesByRoot.set(root, (namesByRoot.get(root) ?? new Set<string>()).add(project.name));
  }
  const owned = new Map<string, string[]>();
  const outside: string[] = [];
  for (const path of new Set(paths)) {
    let folder = Option.some(path);
    let names: ReadonlySet<string> | undefined;
    while (names === undefined && Option.isSome(folder)) {
      names = namesByRoot.get(folder.value);
      folder = parentFolder(folder.value);
    }
    if (names === undefined) outside.push(path);
    for (const name of names ?? []) {
      const list = owned.get(name);
      if (list === undefined) owned.set(name, [path]);
      else list.push(path);
    }
  }
  const owners = EffectArray.flatMap(projects, ({name}) => {
    const list = owned.get(name);
    return list === undefined ? [] : [{name, paths: list}];
  });
  return {owners, outside, wholeRepository};
}

const parentFolder = (path: string) =>
  Option.map(EffectString.lastIndexOf('/')(path), end => EffectString.slice(0, end)(path));

/** The segments of a relative path without `.` and `..`, or undefined when the path leaves its start folder. */
function relativeSegments(value: string): readonly string[] | undefined {
  const segments: string[] = [];
  for (const segment of EffectString.split('/')(EffectString.replaceAll('\\', '/')(value))) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') segments.push(segment);
    else if (segments.pop() === undefined) return undefined;
  }
  return segments;
}

export interface CodeGraphScopeRepository {
  readonly root: string;
  /**
   * The repository-relative form of a path as a person writes it: absolute, relative to the caller with a leading `./`
   * or `../`, or already relative to the repository. Undefined for a path outside the repository.
   */
  readonly relative: (value: string) => string | undefined;
}

export const resolveCodeGraphScopeRepository = Effect.fn('codeGraph.resolveScopeRepository')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const caller = path.resolve(cwd);
  const realCaller = yield* fs.realPath(caller).pipe(Effect.orElseSucceed(() => caller));
  const root = yield* resolveGitWorktreeRoot(caller).pipe(Effect.orElseSucceed(() => realCaller));
  const slashes = EffectString.replaceAll('\\', '/');
  const callerFolder = slashes(path.relative(root, realCaller));
  // Git prints the real path; the request may spell the same root through a symbolic link, as the caller did.
  const roots = EffectArray.map([root, path.resolve(caller, path.relative(realCaller, root))], slashes);
  const relative = (value: string): string | undefined => {
    const written = slashes(EffectString.trim(value));
    const spelled = Option.getOrUndefined(
      EffectArray.findFirst(
        roots,
        candidate => written === candidate || EffectString.startsWith(`${candidate}/`)(written),
      ),
    );
    if (spelled === undefined && path.isAbsolute(written)) return undefined;
    const segments = relativeSegments(
      spelled !== undefined
        ? EffectString.slice(spelled.length)(written)
        : /^\.{1,2}(?:\/|$)/u.test(written)
          ? `${callerFolder}/${written}`
          : written,
    );
    return segments === undefined || segments.length === 0 ? undefined : EffectArray.join(segments, '/');
  };
  return {root, relative} satisfies CodeGraphScopeRepository;
});

export interface CodeGraphScopeEvidence {
  readonly paths: readonly string[];
  /** What the request named that is no path in the repository, for example a graph node id. */
  readonly unresolved?: readonly string[];
  /** Why more paths may exist than `paths` holds. An error without a selection repeats it. */
  readonly incomplete?: string;
}

/** One source of evidence. It is read only when the directory and every earlier tier gave no evidence at all. */
export interface CodeGraphScopeEvidenceTier<E = never, R = never> {
  readonly selectedFrom: CodeGraphScopeEvidenceSource;
  readonly read: (repository: CodeGraphScopeRepository) => Effect.Effect<CodeGraphScopeEvidence, E, R>;
}

const SHOWN_PATHS = 3;
const shownPaths = (paths: readonly string[]) =>
  `${EffectArray.join(EffectArray.map(EffectArray.take(paths, SHOWN_PATHS), visible), ', ')}${
    paths.length > SHOWN_PATHS ? ` and ${paths.length - SHOWN_PATHS} more` : ''
  }`;

const projectLine = (project: CodeGraphScopeProject) =>
  `- ${project.name}: ${EffectArray.join(project.roots, ', ') || 'full repository'}`;

/** The projects that contain all paths; a project for every file only when no narrower root contains any of them. */
function matchingProjects(projects: readonly CodeGraphScopeProject[], paths: readonly string[]) {
  const {owners, outside, wholeRepository} = codeGraphScopeOwners(projects, paths);
  return {
    alternatives: owners.length === 0 ? [] : wholeRepository,
    matched:
      owners.length > 0 || outside.length === 0
        ? owners
        : EffectArray.map(wholeRepository, name => ({name, paths: outside})),
    outside,
  };
}

const noProjectMessage = (
  projects: readonly CodeGraphScopeProject[],
  source: CodeGraphScopeEvidenceSource,
  paths: readonly string[],
) =>
  `No project root contains the ${EVIDENCE_SOURCES[source].many}: ${shownPaths(paths)}. A project can still cover such a file as a dependency of its roots. ` +
  `Set project (or CLI --project) to one of these:\n${EffectArray.join(EffectArray.map(projects, projectLine), '\n')}`;

/** The one project whose roots contain a path, if exactly one does. */
export function codeGraphScopeProjectOfPath(
  projects: readonly CodeGraphScopeProject[],
  path: string,
): string | undefined {
  const {matched} = matchingProjects(projects, [path]);
  return matched.length === 1 ? matched[0]?.name : undefined;
}

/**
 * The project of each path, in order, for a request that may read its paths from different projects. `holders` are the
 * projects whose ready graph has the path; they count only when no root contains it. A path with no project or with
 * several fails with the projects to choose from.
 */
export const assignCodeGraphScopeProjects = Effect.fn('codeGraph.assignScopeProjects')(function* (
  projects: readonly CodeGraphScopeProject[],
  paths: readonly {readonly path: string; readonly holders?: readonly string[]}[],
  source: CodeGraphScopeEvidenceSource,
) {
  const candidates = EffectArray.map(paths, ({holders = [], path}) => {
    const {matched} = matchingProjects(projects, [path]);
    return {names: matched.length === 0 ? holders : EffectArray.map(matched, ({name}) => name), path};
  });
  const unassigned = EffectArray.filter(candidates, ({names}) => names.length === 0);
  if (unassigned.length > 0)
    return yield* CodeGraphScopeRoutingError.make({
      message: noProjectMessage(
        projects,
        source,
        EffectArray.map(unassigned, ({path}) => path),
      ),
      projects,
      reason: 'ambiguous',
    });
  const several = Option.getOrUndefined(EffectArray.findFirst(candidates, ({names}) => names.length > 1));
  if (several !== undefined)
    return yield* CodeGraphScopeRoutingError.make({
      candidates: several.names,
      message: `Graph scope is ambiguous: ${several.names.length} configured projects contain ${visible(several.path)}. Set project (or CLI --project) to one of these: ${EffectArray.join(several.names, ', ')}.`,
      projects,
      reason: 'ambiguous',
    });
  return EffectArray.flatMap(candidates, ({names}) => names);
});

/**
 * Select the project before a scoped read starts. There is no selection when the request names a project or the
 * directory decides; `route` is then the directory's route, if it was resolved, so that the read does not repeat it.
 * The first tier with evidence decides: one project is selected, and every other outcome fails with the projects to
 * choose from. A weaker tier never replaces evidence that selects nothing.
 */
export const selectCodeGraphScopeProject = Effect.fn('codeGraph.selectScopeProject')(function* <
  E = never,
  R = never,
>(input: {
  readonly manifestPath: string;
  readonly cwd: string;
  readonly project: string | undefined;
  readonly tiers: readonly CodeGraphScopeEvidenceTier<E, R>[];
}): Effect.fn.Return<
  {readonly selection?: CodeGraphScopeSelection; readonly route?: CodeGraphScopeRoute},
  E | CodeGraphScopeRoutingError,
  R | Effect.Services<ReturnType<typeof inferCodeGraphScopeRoute>>
> {
  if (input.project !== undefined) return {};
  const {ambiguous, route} = yield* inferCodeGraphScopeRoute(input.manifestPath, input.cwd);
  if (ambiguous === undefined) return {route};
  const projects = ambiguous.projects ?? [];
  const repository = yield* resolveCodeGraphScopeRepository(input.cwd);
  const notes: string[] = [];
  const fail = (message: string, candidates?: readonly string[]) =>
    CodeGraphScopeRoutingError.make({
      reason: 'ambiguous',
      projects,
      ...(candidates === undefined ? {} : {candidates}),
      message: EffectArray.join([message, ...notes], '\n'),
    });
  for (const tier of input.tiers) {
    const {incomplete, paths, unresolved = []} = yield* tier.read(repository);
    if (incomplete !== undefined) notes.push(incomplete);
    if (paths.length === 0 && unresolved.length === 0) continue;
    const {many} = EVIDENCE_SOURCES[tier.selectedFrom];
    const {alternatives, matched, outside} = matchingProjects(projects, paths);
    const [selected] = matched;
    if (selected === undefined)
      return yield* fail(noProjectMessage(projects, tier.selectedFrom, [...outside, ...unresolved]));
    if (matched.length > 1) {
      return yield* fail(
        `Graph scope is ambiguous: the ${many} are in ${matched.length} configured projects. Set project (or CLI --project) to one of these:\n${EffectArray.join(
          [
            ...EffectArray.map(matched, project => `- ${project.name}: ${shownPaths(project.paths)}`),
            ...EffectArray.map(alternatives, name => `- ${name}: full repository`),
          ],
          '\n',
        )}${outside.length === 0 ? '' : `\n${alternatives.length === 0 ? 'Outside the roots of these projects' : 'Only in the full repository'}: ${shownPaths(outside)}`}`,
        [...EffectArray.map(matched, project => project.name), ...alternatives],
      );
    }
    return {
      selection: {project: selected.name, selectedFrom: tier.selectedFrom, path: selected.paths[0] ?? ''},
    };
  }
  return yield* notes.length === 0 ? ambiguous : fail(ambiguous.message);
});
