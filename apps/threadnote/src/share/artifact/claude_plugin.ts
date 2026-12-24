import {Array as EffectArray, Console, Effect, FileSystem, Option, Predicate, Result} from 'effect';
import {parse} from 'yaml';

import {SystemInfo} from '@threadnote/platform/system';

import {atomicAgentWrite} from '../../agent_integration/index.js';
import {exists, isDirectory, parseJsonConfigObject, portablePath, readFileIfExists} from '../../utils.js';

import {
  ARTIFACT_INSTALL_METADATA_VERSION,
  BUNDLE_INSTALL_METADATA_FILE,
  pathDirname,
  pathJoin,
  readFile,
  readdir,
  shownText,
} from '../core.js';

import {BUNDLE_BACKUP_SUFFIX, BUNDLE_STAGING_SUFFIX, compareStrings, isContainedMemberPath} from './support.js';
import * as EffectString from 'effect/String';

// Claude Code reads only direct children of ~/.claude/skills. A plugin manifest
// in the namespace folder makes it list the skills in the nested folders.
export type ClaudePluginNamespace = 'threadnote' | 'threadnote-packs';

interface SkillFolder {
  readonly entry: string;
  readonly name: string;
}

const NAMESPACES = ['threadnote', 'threadnote-packs'] as const;

const claudeSkillsRoot = Effect.fn('share.claudeSkillsRoot')(function* () {
  return yield* pathJoin((yield* SystemInfo).homeDirectory, '.claude', 'skills');
});

const manifestPathOf = (root: string) => pathJoin(root, '.claude-plugin', 'plugin.json');

export const refreshClaudePluginManifests = Effect.fn('share.refreshClaudePluginManifests')(function* (
  options: {readonly dryRun?: boolean} = {},
) {
  const messages: string[] = [];
  const warnings: string[] = [];
  const skillsRoot = yield* claudeSkillsRoot();
  for (const namespace of NAMESPACES) {
    const result = yield* Effect.result(
      refreshManifest(skillsRoot, namespace, options.dryRun === true, messages, warnings),
    );
    if (Result.isFailure(result)) {
      const error = result.failure;
      warnings.push(
        `Could not update the Claude plugin manifest for ${namespace}: ${shownText(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }
  return {messages, warnings};
});

/** For install and repair: prints the changes and never fails the caller. */
export const reconcileClaudePluginManifests = Effect.fn('share.reconcileClaudePluginManifests')(
  function* (options: {readonly dryRun: boolean}) {
    const {messages, warnings} = yield* refreshClaudePluginManifests(options);
    for (const message of messages) {
      yield* Console.log(message);
    }
    for (const warning of warnings) {
      yield* Console.log(`WARN ${warning}`);
    }
  },
  effect => Effect.ignoreCause(effect),
);

/** For the session start hook: no output, a time limit, and no failure. */
export const refreshClaudePluginManifestsQuietly = refreshClaudePluginManifests().pipe(
  Effect.timeout('2 seconds'),
  Effect.ignoreCause,
);

/** For uninstall: removes only the manifests that Threadnote wrote. The skill files stay. */
export const removeClaudePluginManifests = Effect.fn('share.removeClaudePluginManifests')(
  function* (options: {readonly dryRun: boolean}) {
    const skillsRoot = yield* claudeSkillsRoot();
    for (const namespace of NAMESPACES) {
      const root = yield* pathJoin(skillsRoot, namespace);
      const manifestPath = yield* manifestPathOf(root);
      const existing = yield* readFileIfExists(manifestPath);
      if (existing === undefined || !isOwnManifest(namespace, existing)) {
        continue;
      }
      if (!options.dryRun) {
        yield* removeManifest(manifestPath);
      }
      yield* Console.log(
        `${options.dryRun ? 'Would remove' : 'Removed'} ${yield* portablePath(manifestPath)}. The skill files stay in ${yield* portablePath(root)}, and Claude Code ${options.dryRun ? 'would no longer list' : 'no longer lists'} them.`,
      );
    }
  },
  effect =>
    Effect.catch(effect, error =>
      Console.log(`WARN Could not remove a Claude plugin manifest: ${shownText(String(error))}`),
    ),
);

const removeManifest = Effect.fn('share.removeClaudePluginManifest')(function* (manifestPath: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(manifestPath);
  const folder = yield* pathDirname(manifestPath);
  if ((yield* readdir(folder)).length === 0) {
    yield* fs.remove(folder, {recursive: true});
  }
});

const refreshManifest = Effect.fn('share.refreshClaudePluginManifest')(function* (
  skillsRoot: string,
  namespace: ClaudePluginNamespace,
  dryRun: boolean,
  messages: string[],
  warnings: string[],
) {
  const root = yield* pathJoin(skillsRoot, namespace);
  const folders = namespace === 'threadnote' ? yield* collectTeamFolders(root) : yield* collectPackFolders(root);
  const byEntry = new Map(EffectArray.map(folders, folder => [folder.entry, folder.name]));
  const entries = [...byEntry.keys()].sort(compareStrings);
  const manifestPath = yield* manifestPathOf(root);
  const present = yield* exists(manifestPath);
  if (entries.length === 0 && !present) {
    return;
  }
  const existing = present ? yield* readFile(manifestPath, 'utf8') : undefined;
  if (existing !== undefined && !isOwnManifest(namespace, existing)) {
    if (entries.length > 0) {
      warnings.push(
        `Threadnote did not write ${yield* portablePath(manifestPath)}, so Claude Code does not list the installed skills. Move the file and install again.`,
      );
    }
    return;
  }
  if (entries.length === 0) {
    if (!dryRun) {
      yield* removeManifest(manifestPath);
    }
    messages.push(
      `${dryRun ? 'Would remove' : 'Removed'} ${yield* portablePath(manifestPath)}: no installed skill is left.`,
    );
    return;
  }
  const names = new Map<string, string[]>();
  for (const entry of entries) {
    const name = byEntry.get(entry) ?? '';
    names.set(name, [...(names.get(name) ?? []), entry]);
  }
  for (const [name, sources] of [...names].sort(([a], [b]) => compareStrings(a, b))) {
    if (sources.length > 1) {
      warnings.push(
        `More than one installed skill has the name "${shownText(name)}" (${shownText(EffectArray.join(sources, ', '))}). Claude Code shows only one of them as /${namespace}:${shownText(name)}.`,
      );
    }
  }
  const content = serializeManifest(namespace, entries);
  if (content === existing) {
    return;
  }
  if (dryRun) {
    messages.push(`Would write ${yield* portablePath(manifestPath)}.`);
    return;
  }
  // Atomic, because session start hooks of two sessions can write at the same time.
  yield* atomicAgentWrite(manifestPath, content);
  messages.push(
    `Wrote ${yield* portablePath(manifestPath)}. Claude Code (2.1.157 or later) lists the skills as /${namespace}:<skill>. Start a new session.`,
  );
});

// The name that Claude Code shows: the frontmatter name, else the folder name, with each other character replaced.
const readSkillFolder = Effect.fn('share.readClaudeSkillFolder')(function* (
  root: string,
  segments: readonly string[],
  folderName: string,
) {
  const content = yield* readFileIfExists(yield* pathJoin(root, ...segments, 'SKILL.md'));
  if (content === undefined) {
    return [];
  }
  const name = EffectString.replace(/[^A-Za-z0-9_-]/g, '-')(declaredSkillName(content) ?? folderName);
  return [{entry: `./${EffectArray.join(segments, '/')}`, name}];
});

function declaredSkillName(content: string): string | undefined {
  const lines = EffectString.split(/\r?\n/)(EffectString.replace(/^\uFEFF/, '')(content));
  const isFence = (line: string) => EffectString.trimEnd(line) === '---';
  const end = EffectArray.findFirstIndex(lines, (line, index) => index > 0 && isFence(line));
  if (!isFence(lines[0]) || Option.isNone(end)) {
    return undefined;
  }
  // A header that does not parse must not stop the refresh.
  const header = Result.try((): unknown =>
    parse(EffectArray.join(lines.slice(1, end.value), '\n'), {logLevel: 'error', uniqueKeys: false}),
  );
  if (Result.isFailure(header) || !Predicate.isObject(header.success)) {
    return undefined;
  }
  const {name} = header.success;
  return typeof name === 'string' && name !== '' ? name : undefined;
}

const collectTeamFolders = Effect.fn('share.collectClaudeTeamFolders')(function* (root: string) {
  const folders: SkillFolder[] = [];
  for (const team of yield* childDirectories(root)) {
    for (const skill of yield* childDirectories(yield* pathJoin(root, team))) {
      folders.push(...(yield* readSkillFolder(root, [team, skill], skill)));
    }
  }
  return folders;
});

const collectPackFolders = Effect.fn('share.collectClaudePackFolders')(function* (root: string) {
  const folders: SkillFolder[] = [];
  for (const team of yield* childDirectories(root)) {
    for (const pack of yield* childDirectories(yield* pathJoin(root, team))) {
      const packDir = yield* pathJoin(root, team, pack);
      for (const member of yield* recordedPackMembers(packDir, team, pack)) {
        const segments = EffectString.split(member, '/');
        if (segments[segments.length - 1] === 'SKILL.md' && (yield* isContainedMemberPath(packDir, member))) {
          const folder = segments.slice(0, -1);
          folders.push(...(yield* readSkillFolder(root, [team, pack, ...folder], folder[folder.length - 1] ?? pack)));
        }
      }
    }
  }
  return folders;
});

const childDirectories = Effect.fn('share.claudeChildDirectories')(function* (dir: string) {
  if (!(yield* isDirectory(dir))) {
    return [];
  }
  const entries = yield* readdir(dir, {withFileTypes: true});
  const visible = EffectArray.filter(
    entries,
    entry =>
      entry.isDirectory() &&
      !EffectString.startsWith('.')(entry.name) &&
      !EffectString.endsWith(BUNDLE_BACKUP_SUFFIX)(entry.name) &&
      !EffectString.endsWith(BUNDLE_STAGING_SUFFIX)(entry.name),
  );
  return EffectArray.map(visible, entry => entry.name).sort(compareStrings);
});

const recordedPackMembers = Effect.fn('share.recordedClaudePackMembers')(function* (
  packDir: string,
  team: string,
  pack: string,
) {
  const raw = yield* readFileIfExists(yield* pathJoin(packDir, BUNDLE_INSTALL_METADATA_FILE));
  const metadata = raw === undefined ? undefined : parseJsonConfigObject(raw);
  const artifact = metadata?.artifact;
  if (
    metadata?.version !== ARTIFACT_INSTALL_METADATA_VERSION ||
    metadata.team !== team ||
    !Predicate.isObject(artifact) ||
    artifact.kind !== 'pack' ||
    artifact.name !== pack ||
    !EffectArray.isArray(metadata.members)
  ) {
    return [];
  }
  return EffectArray.flatMap(metadata.members, member =>
    Predicate.isObject(member) && typeof member.path === 'string' ? [member.path] : [],
  );
});

function serializeManifest(namespace: ClaudePluginNamespace, skills: readonly string[]): string {
  const manifest = {
    name: namespace,
    description: 'Team skills that Threadnote installed. Threadnote writes this file.',
    // Without these, Claude Code also loads the agents/, commands/ and output-styles/ folders, which a team
    // name can create.
    agents: [],
    commands: [],
    outputStyles: [],
    skills,
  };
  return `${JSON.stringify(manifest, undefined, 2)}\n`;
}

// Ours only if Threadnote would write exactly these bytes, so a hand edit is kept.
function isOwnManifest(namespace: ClaudePluginNamespace, content: string): boolean {
  const skills = parseJsonConfigObject(content)?.skills;
  return (
    EffectArray.isArray(skills) &&
    serializeManifest(
      namespace,
      EffectArray.filter(skills, skill => typeof skill === 'string'),
    ) === content
  );
}
