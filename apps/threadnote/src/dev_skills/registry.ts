import {Array as EffectArray} from 'effect';
import {Effect, FileSystem, Path, Schema} from 'effect';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {SystemInfo} from '@threadnote/platform/system';
import {userShell} from '@threadnote/platform/command';
import {installationRoot} from '../process/standalone_lease.js';
import {realHomePath} from '../setup/lock.js';
import {
  DevSkillsError,
  type DevSkillsAction,
  type DevSkillsConsumer,
  type DevSkillsManifest,
  type DevSkillsTarget,
} from './contract.js';
import {
  compareWrite,
  decode,
  fail,
  hash,
  isRecord,
  isSymbolicLink,
  json,
  readOptional,
  requireValue,
  stableJson,
  statOptional,
} from './files.js';
import {parseHistoricalDevSkillsManifest} from './manifest.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

function reject(code: string, message: string): never {
  throw fail(code, message);
}

export interface Enrollment extends DevSkillsConsumer {
  readonly state: 'enrolled' | 'removed';
  readonly enabled: boolean;
  readonly createdBy?: string;
}
export interface HomeIndex {
  readonly schemaVersion: 2;
  readonly home: string;
  readonly installationRoot: string;
  readonly targets: Readonly<Record<string, Enrollment>>;
}
export interface RuntimeIndex {
  readonly schemaVersion: 2;
  readonly installationRoot: string;
  readonly enrollments: Readonly<Record<string, Enrollment>>;
}
export interface PhysicalReceipt {
  readonly schemaVersion: 1;
  readonly skillRoot: string;
  readonly layout: 'directory' | 'flat';
  readonly manifest: DevSkillsManifest;
  readonly generations: Readonly<Record<string, DevSkillsManifest>>;
  readonly entrypoints: Readonly<Record<string, string>>;
  readonly consumers: Readonly<Record<string, DevSkillsConsumer>>;
}
const absolute = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/u.test(value) &&
  !Effect2.pipe(value, EffectString.includes('\0'));
export const consumerId = (consumer: DevSkillsConsumer) =>
  hash(
    JSON.stringify({
      home: consumer.home,
      surfaceId: consumer.target.surfaceId,
      profile: consumer.target.profile,
      scope: consumer.target.scope,
      cwd: consumer.target.cwd ?? null,
    }),
  );
export function parseTarget(value: unknown): DevSkillsTarget {
  requireValue(
    isRecord(value) &&
      typeof value.surfaceId === 'string' &&
      typeof value.agentId === 'string' &&
      ['desktop', 'codex-cloud-personal', 'cursor-cloud-personal'].includes(String(value.profile)) &&
      ['user', 'project', 'local'].includes(String(value.scope)) &&
      absolute(value.skillRoot) &&
      ['directory', 'flat'].includes(String(value.layout)) &&
      EffectArray.isArray(value.discoveryRoots) &&
      value.discoveryRoots.length <= 8 &&
      EffectArray.every(value.discoveryRoots, absolute) &&
      (value.cwd === undefined || absolute(value.cwd)),
    'Invalid pinned development skills target.',
  );
  const profile =
    value.profile === 'desktop' || value.profile === 'codex-cloud-personal' || value.profile === 'cursor-cloud-personal'
      ? value.profile
      : reject('invalid-index', 'Invalid pinned development skills target.');
  const scope =
    value.scope === 'user' || value.scope === 'project' || value.scope === 'local'
      ? value.scope
      : reject('invalid-index', 'Invalid pinned development skills target.');
  const layout =
    value.layout === 'directory' || value.layout === 'flat'
      ? value.layout
      : reject('invalid-index', 'Invalid pinned development skills target.');
  const skillRoot = absolute(value.skillRoot)
    ? value.skillRoot
    : reject('invalid-index', 'Invalid pinned development skills target.');
  const discoveryRoots = EffectArray.map(value.discoveryRoots, root =>
    absolute(root) ? root : reject('invalid-index', 'Invalid pinned development skills target.'),
  );
  const cwd = value.cwd;
  if (cwd !== undefined && !absolute(cwd)) reject('invalid-index', 'Invalid pinned development skills target.');
  return {
    surfaceId: value.surfaceId,
    agentId: value.agentId,
    profile,
    scope,
    skillRoot,
    layout,
    discoveryRoots,
    ...(cwd === undefined ? {} : {cwd}),
  };
}
function parseConsumer(value: unknown): DevSkillsConsumer {
  requireValue(
    isRecord(value) && absolute(value.home) && absolute(value.installationRoot),
    'Invalid development skills consumer.',
  );
  return {home: value.home, installationRoot: value.installationRoot, target: parseTarget(value.target)};
}
function parseEnrollments(value: unknown, version: 1 | 2): Record<string, Enrollment> {
  requireValue(isRecord(value) && EffectRecord.keys(value).length <= 1024, 'Invalid enrollment index.');
  const result: Record<string, Enrollment> = {};
  for (const [key, entry] of EffectRecord.toEntries(value)) {
    const consumer = parseConsumer(entry);
    requireValue(
      isRecord(entry) && ['enrolled', 'removed'].includes(String(entry.state)) && key === consumerId(consumer),
      'Invalid enrollment identity.',
    );
    requireValue(
      (version === 1 && entry.enabled === undefined) ||
        (version === 2 && typeof entry.enabled === 'boolean' && (entry.state !== 'removed' || !entry.enabled)),
      'Invalid enrollment enablement.',
    );
    requireValue(
      entry.createdBy === undefined ||
        (version === 2 &&
          typeof entry.createdBy === 'string' &&
          /^[a-f0-9]{64}$/u.test(entry.createdBy) &&
          entry.state === 'enrolled'),
      'Invalid setup ownership checkpoint.',
    );
    const state =
      entry.state === 'enrolled' || entry.state === 'removed'
        ? entry.state
        : reject('invalid-index', 'Invalid enrollment identity.');
    result[key] = {
      ...consumer,
      state,
      enabled: version === 1 ? state === 'enrolled' : entry.enabled === true,
      ...(entry.createdBy ? {createdBy: entry.createdBy} : {}),
    };
  }
  return result;
}
export function parseHomeIndex(value: unknown): HomeIndex {
  requireValue(
    isRecord(value) &&
      (value.schemaVersion === 1 || value.schemaVersion === 2) &&
      absolute(value.home) &&
      absolute(value.installationRoot),
    'Invalid home enrollment index.',
  );
  const targets = parseEnrollments(value.targets, value.schemaVersion);
  requireValue(
    EffectArray.every(
      EffectRecord.values(targets),
      entry => entry.home === value.home && entry.installationRoot === value.installationRoot,
    ),
    'Enrollment home/runtime identity differs.',
  );
  return {schemaVersion: 2, home: value.home, installationRoot: value.installationRoot, targets};
}
export function parseRuntimeIndex(value: unknown): RuntimeIndex {
  requireValue(
    isRecord(value) && (value.schemaVersion === 1 || value.schemaVersion === 2) && absolute(value.installationRoot),
    'Invalid runtime enrollment index.',
  );
  const enrollments = parseEnrollments(value.enrollments, value.schemaVersion);
  requireValue(
    EffectArray.every(EffectRecord.values(enrollments), entry => entry.installationRoot === value.installationRoot),
    'Enrollment runtime identity differs.',
  );
  return {schemaVersion: 2, installationRoot: value.installationRoot, enrollments};
}
export function entrypointPath(layout: DevSkillsTarget['layout'], id: string) {
  return layout === 'flat' ? `${id}.md` : `${id}/SKILL.md`;
}
export function parseReceipt(value: unknown): PhysicalReceipt {
  requireValue(
    isRecord(value) &&
      value.schemaVersion === 1 &&
      absolute(value.skillRoot) &&
      ['directory', 'flat'].includes(String(value.layout)) &&
      isRecord(value.entrypoints) &&
      isRecord(value.generations) &&
      EffectRecord.keys(value.generations).length <= 1024 &&
      isRecord(value.consumers) &&
      EffectRecord.keys(value.consumers).length <= 1024,
    'Invalid physical skills receipt.',
  );
  const manifest = parseHistoricalDevSkillsManifest(value.manifest);
  const generations: Record<string, DevSkillsManifest> = {};
  for (const [key, generation] of EffectRecord.toEntries(value.generations)) {
    const decoded = parseHistoricalDevSkillsManifest(generation);
    requireValue(key === decoded.digest, 'Invalid retained generation identity.');
    generations[key] = decoded;
  }
  requireValue(manifest.digest in generations, 'Current generation is not owned.');
  const layout =
    value.layout === 'directory' || value.layout === 'flat'
      ? value.layout
      : reject('invalid-index', 'Invalid physical skills receipt.');
  const allowed = new Set(EffectArray.map(manifest.skills, member => entrypointPath(layout, member.id)));
  const entrypoints: Record<string, string> = {};
  for (const [key, content] of EffectRecord.toEntries(value.entrypoints)) {
    requireValue(
      allowed.has(key) && typeof content === 'string' && content.length <= 300_000,
      'Invalid discovery entrypoint receipt.',
    );
    entrypoints[key] = content;
  }
  const consumers: Record<string, DevSkillsConsumer> = {};
  for (const [key, entry] of EffectRecord.toEntries(value.consumers)) {
    const consumer = parseConsumer(entry);
    requireValue(
      key === consumerId(consumer) &&
        consumer.target.skillRoot === value.skillRoot &&
        consumer.target.layout === layout,
      'Physical consumer identity differs.',
    );
    consumers[key] = consumer;
  }
  requireValue(
    EffectRecord.keys(consumers).length === 0
      ? EffectRecord.keys(entrypoints).length === 0
      : EffectRecord.keys(entrypoints).length === allowed.size,
    'Incomplete discovery entrypoint ownership.',
  );
  return {schemaVersion: 1, skillRoot: value.skillRoot, layout, manifest, generations, entrypoints, consumers};
}
export const homeIndexPath = (path: Path.Path, home: string) => path.join(home, 'dev-skills', 'index.json');
export const runtimeIndexPath = (path: Path.Path, root: string) => path.join(root, 'dev-skills-enrollment.json');
export const physicalDirectory = (path: Path.Path, root: string) => path.join(root, '.threadnote-dev-skills');
export const receiptPath = (path: Path.Path, root: string) => path.join(physicalDirectory(path, root), 'receipt.json');
export const enablementJournalPath = (path: Path.Path, home: string) =>
  path.join(home, 'dev-skills', 'enablement-journal.json');
export const journalPath = (path: Path.Path, root: string) => path.join(physicalDirectory(path, root), 'journal.json');
/** Only genuine absence permits legacy uninstall; even dangling or empty state requires normal ownership checks. */
export const hasDevSkillsHomeState = Effect.fn('devSkills.hasHomeState')(function* (config: RuntimeConfig) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(homeIndexPath(path, yield* realHomePath(config.agentContextHome)));
  const link = yield* fs.readLink(directory).pipe(Effect.result);
  if (link._tag === 'Success') return true;
  if (!['NotFound', 'InvalidArgument', 'Unknown'].includes(link.failure.reason._tag)) return yield* link.failure;
  if (yield* statOptional(directory)) return true;
  if (link.failure.reason._tag !== 'NotFound') return yield* link.failure;
  return false;
});
type TargetSelector = Pick<DevSkillsTarget, 'surfaceId' | 'profile' | 'scope' | 'cwd'>;
/** Repeat every selector field, so a command selects this exact target. */
export const targetArguments = (platform: NodeJS.Platform, target: TargetSelector) =>
  EffectArray.join(
    [
      `--agent ${target.surfaceId}`,
      `--profile ${target.profile}`,
      `--scope ${target.scope}`,
      ...(target.cwd === undefined
        ? []
        : [`--cwd ${platform === 'win32' ? userShell(platform).quote(target.cwd) : JSON.stringify(target.cwd)}`]),
    ],
    ' ',
  );
export const devSkillsCommand = (
  platform: NodeJS.Platform,
  home: string,
  action: DevSkillsAction,
  target: TargetSelector,
) => `threadnote --home ${userShell(platform).quote(home)} dev-skills ${action} ${targetArguments(platform, target)}`;
/** Names the home, because the terminal of the user can have another one than the agent. */
export const runDoctorText = (platform: NodeJS.Platform, home: string) => {
  const shell = userShell(platform);
  return `run${shell.inShell}: threadnote --home ${shell.quote(home)} doctor`;
};
type MovedHomeAction = 'install' | 'uninstall' | 'update';
/**
 * A copied or moved home. Its index records the skill files under the other path, so only the user can put it aside.
 * An uninstall does not install the workflows first; the skill files then stay.
 */
const movedHome = Effect.fn('devSkills.movedHome')(function* (
  file: string,
  home: string,
  index: HomeIndex,
  action: MovedHomeAction,
) {
  const path = yield* Path.Path;
  const {platform} = yield* SystemInfo;
  const shell = userShell(platform);
  const directory = path.join(home, 'dev-skills');
  const enrolled = EffectArray.filter(EffectRecord.values(index.targets), ({state}) => state === 'enrolled');
  // `withoutFormerNames` reads the last record, so the record of an earlier move gets another name.
  const old = `${directory}.old`;
  let earlier = 1;
  while (yield* statOptional(`${old}.${earlier}`)) earlier++;
  const putAside = [
    ...((yield* statOptional(old)) ? [shell.move([old], `${old}.${earlier}`)] : []),
    shell.move([directory], old),
  ];
  const install = EffectArray.flatMap(enrolled, ({enabled, target}) =>
    enabled ? [devSkillsCommand(platform, home, 'install', target)] : [],
  );
  const steps = shell.sequence([...putAside, ...install]);
  const copied =
    (yield* realHomePath(index.home)) !== home &&
    (yield* statOptional(index.home).pipe(Effect.orElseSucceed(() => undefined))) !== undefined;
  const skillRoots = EffectArray.join(new Set(EffectArray.map(enrolled, ({target}) => target.skillRoot)), ', ');
  return DevSkillsError.make({
    code: 'moved-home',
    copied,
    message:
      (action === 'update' ? 'The update did not start. ' : '') +
      (copied
        ? 'The development workflows of this home belong to another home. '
        : 'The development workflows were installed when this home had another path. ') +
      `File: ${file}. The ${copied ? 'other home' : 'other path'}: ${index.home}. This home: ${home}. ` +
      (action === 'install'
        ? `To install them for this home, run${shell.inShell}: ${steps}`
        : action === 'update'
          ? `To install them for this home, run${shell.inShell} \`${steps}\`. ` +
            'Then run `threadnote update` again with the same options.'
          : `Run${shell.inShell} \`${shell.sequence(putAside)}\`. Then run \`threadnote uninstall\` again with the same options. ` +
            `The workflow files stay in ${skillRoots || 'their folders'}.`),
  });
});
export const isMovedHome = (cause: unknown): cause is DevSkillsError =>
  Schema.is(DevSkillsError)(cause) && cause.code === 'moved-home';
export const readHomeIndex = Effect.fn('devSkills.homeIndex')(function* (
  config: RuntimeConfig,
  action: MovedHomeAction = 'install',
) {
  const path = yield* Path.Path;
  const home = yield* realHomePath(config.agentContextHome);
  const content = yield* readOptional(homeIndexPath(path, home));
  const index = content === null ? undefined : yield* decode(content, parseHomeIndex);
  if (index && index.home !== home) return yield* yield* movedHome(homeIndexPath(path, home), home, index, action);
  return {content, index};
});
/** Before the first change, because the output of a child process hides local paths. Other problems do not stop here. */
export const failForMovedHome = (config: RuntimeConfig, action: MovedHomeAction) =>
  readHomeIndex(config, action).pipe(
    Effect.asVoid,
    Effect.catchIf(
      cause => !isMovedHome(cause),
      () => Effect.void,
    ),
  );
/** The steps of the user for a copied or moved home. Other problems of the workflows stay with their own commands. */
export const movedHomeProblem = (config: RuntimeConfig) =>
  readHomeIndex(config).pipe(
    Effect.as(undefined),
    Effect.catch(cause => Effect.succeed(isMovedHome(cause) ? cause : undefined)),
  );
/** An absent home can be on a disk that is not connected, so its shared skill files and receipt entries stay. */
export const isAbsentHome = (home: string) =>
  statOptional(home).pipe(
    Effect.map(info => info === undefined),
    Effect.orElseSucceed(() => false),
  );
/**
 * The entries of all homes without the former names of this home. A former name is another name of this home, or the
 * absent path that the record next to this home names after the user moved it (`dev-skills.old`, see `movedHome`).
 * The first install after the move replaces that entry. If this home has its own entry, the other one is of the
 * original of a copy. All other homes stay, because an absent home can be on a disk that is not connected.
 */
export const withoutFormerNames = Effect.fn('devSkills.withoutFormerNames')(function* <A extends DevSkillsConsumer>(
  entries: Readonly<Record<string, A>>,
  home: string,
) {
  const path = yield* Path.Path;
  const moved = yield* readOptional(path.join(home, 'dev-skills.old', 'index.json')).pipe(
    Effect.flatMap(content => (content === null ? Effect.undefined : decode(content, parseHomeIndex))),
    Effect.orElseSucceed(() => undefined),
  );
  const kept: Record<string, A> = {};
  for (const [id, entry] of EffectRecord.toEntries(entries)) {
    const former =
      entry.home !== home &&
      ((yield* realHomePath(entry.home)) === home ||
        (entry.home === moved?.home &&
          entries[consumerId({...entry, home})] === undefined &&
          (yield* isAbsentHome(entry.home))));
    if (!former) kept[id] = entry;
  }
  return kept;
});
/** Directories whose children can be mount points; a missing child there may be an unmounted volume. */
const MOUNT_CONTAINERS = new Set(['/Volumes', '/Network', '/mnt', '/media', '/net', '/run', '/run/media']);
/**
 * A home directory counts as deleted when it is absent and its nearest existing ancestor is an ordinary, non-empty
 * directory, for example a removed temporary directory. Any doubt keeps the entry: an I/O error, a symbolic link on
 * the missing part of the path, or a nearest ancestor that is the filesystem root, a mount container, a per-user
 * media directory, or an empty directory such as the mount point of an unmounted volume. Known limit: a home under an
 * autofs directory whose server is down, or under a non-empty unmounted mount point, can still count as deleted.
 */
const homeDeleted = Effect.fn('devSkills.homeDeleted')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.gen(function* () {
    let ancestor = directory;
    while (!(yield* statOptional(ancestor))) {
      // A dangling link can point to an unmounted volume.
      if ((yield* isSymbolicLink(ancestor)) || path.dirname(ancestor) === ancestor) return false;
      ancestor = path.dirname(ancestor);
    }
    if (ancestor === directory || path.dirname(ancestor) === ancestor) return false;
    const parent = path.dirname(ancestor);
    if (MOUNT_CONTAINERS.has(ancestor) || parent === '/media' || parent === '/run/media') return false;
    return (yield* fs.readDirectory(ancestor)).length > 0;
  }).pipe(Effect.orElseSucceed(() => false));
});
/** Transaction and restore journals record exact registry bytes; a registry rewrite would block their recovery. */
const pendingJournal = Effect.fn('devSkills.pendingJournal')(function* (
  enrollments: Readonly<Record<string, Enrollment>>,
) {
  const path = yield* Path.Path;
  for (const entry of EffectRecord.values(enrollments)) {
    const files = [
      journalPath(path, entry.target.skillRoot),
      path.join(physicalDirectory(path, entry.target.skillRoot), 'restore-journal.json'),
      enablementJournalPath(path, entry.home),
    ];
    // An unreadable or unsafe journal path is a doubt too.
    for (const file of files)
      if ((yield* readOptional(file).pipe(Effect.orElseSucceed(() => 'unreadable'))) !== null) return true;
  }
  return false;
});
/**
 * A registry entry is stale when its home directory was deleted, for example a temporary home, or when it belongs
 * to the current home and that home has no home index. Registry writes drop stale entries, so a re-created home can
 * install again. Another home that only lost its index stays pending for refresh.
 */
const liveEnrollments = Effect.fn('devSkills.liveEnrollments')(function* (
  enrollments: Readonly<Record<string, Enrollment>>,
  home: string | undefined,
  homeContent: string | null,
) {
  const live: Record<string, Enrollment> = {};
  for (const [id, entry] of EffectRecord.toEntries(enrollments)) {
    const stale = entry.home === home ? homeContent === null : yield* homeDeleted(entry.home);
    if (!stale) live[id] = entry;
  }
  return live;
});
/**
 * A prune-only registry write: drop the entries of deleted homes when no other change writes the registry. The
 * caller holds the runtime enrollment coordinator; the compare-and-write keeps a concurrent change intact. A pending
 * journal of any enrolled target or home skips the write, so its recovery still finds the bytes it recorded.
 */
export const pruneDeletedHomeEnrollments = Effect.fn('devSkills.pruneDeletedHomeEnrollments')(function* (root: string) {
  const path = yield* Path.Path;
  const file = runtimeIndexPath(path, root);
  const content = yield* readOptional(file);
  if (content === null) return 0;
  const runtime = yield* decode(content, parseRuntimeIndex);
  const live = yield* liveEnrollments(runtime.enrollments, undefined, null);
  const removed = EffectRecord.keys(runtime.enrollments).length - EffectRecord.keys(live).length;
  if (removed === 0 || (yield* pendingJournal(runtime.enrollments))) return 0;
  yield* compareWrite(file, content, json({...runtime, enrollments: live}));
  return removed;
});
/** A registry write may drop foreign entries of deleted homes, but it never adds or rewrites one. */
export const keepsForeignEnrollments = (
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
  own: string,
) =>
  EffectArray.every(
    EffectRecord.toEntries(after),
    ([key, entry]) => key === own || stableJson(before[key]) === stableJson(entry),
  );
export const enrollmentContext = Effect.fn('devSkills.enrollmentContext')(function* (config: RuntimeConfig) {
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const home = yield* realHomePath(config.agentContextHome);
  const homeRead = yield* readHomeIndex(config);
  const root = homeRead.index?.installationRoot ?? installationRoot(path, system);
  const runtimeContent = yield* readOptional(runtimeIndexPath(path, root));
  const runtime =
    runtimeContent === null
      ? {schemaVersion: 2 as const, installationRoot: root, enrollments: {}}
      : yield* decode(runtimeContent, parseRuntimeIndex);
  if (runtime.installationRoot !== root) {
    const file = runtimeIndexPath(path, root);
    return yield* yield* restoredElsewhere('Pinned runtime identity differs.', file, runtime.installationRoot, root, [
      userShell(system.platform).move([file], `${file}.old`),
    ]);
  }
  return {
    home,
    root,
    homeContent: homeRead.content,
    runtimeContent,
    homeIndex: homeRead.index ?? {schemaVersion: 2 as const, home, installationRoot: root, targets: {}},
    runtimeIndex: {
      ...runtime,
      enrollments: yield* liveEnrollments(yield* withoutFormerNames(runtime.enrollments, home), home, homeRead.content),
    },
  };
});
/** A file that records another directory. When it is a copy, for example from a backup, the user can put it aside. */
const restoredElsewhere = Effect.fn('devSkills.restoredElsewhere')(function* (
  problem: string,
  file: string,
  recorded: string,
  current: string,
  commands: readonly string[],
) {
  const shell = userShell((yield* SystemInfo).platform);
  // Another name of the same directory is not a copy, and other homes can use it.
  if ((yield* realHomePath(recorded)) === (yield* realHomePath(current))) return fail('invalid-state', problem);
  return fail(
    'invalid-state',
    `${problem} File: ${file}. It was written for another directory: ${recorded}. ` +
      `If these files are a copy, run${shell.inShell} \`${shell.sequence(commands)}\` to put them aside. ` +
      'Do this only if the other directory does not use these files. ' +
      'Then run your `threadnote` command again, without the `mv` step.',
  );
});
/** The existing files and folders of the workflows in one skill directory. */
export const workflowPaths = Effect.fn('devSkills.workflowPaths')(function* (
  skillRoot: string,
  receipt: PhysicalReceipt,
) {
  const path = yield* Path.Path;
  const names = new Set(
    EffectArray.map(EffectRecord.keys(receipt.entrypoints), key => EffectString.split(key, '/')[0]),
  );
  const present = [physicalDirectory(path, skillRoot)];
  for (const name of names) {
    const entry = path.join(skillRoot, name);
    if (yield* statOptional(entry)) present.push(entry);
  }
  return present;
});
export const readReceipt = Effect.fn('devSkills.receipt')(function* (target: DevSkillsTarget) {
  const path = yield* Path.Path;
  const file = receiptPath(path, target.skillRoot);
  const content = yield* readOptional(file);
  const receipt = content === null ? undefined : yield* decode(content, parseReceipt);
  if (receipt && receipt.skillRoot !== target.skillRoot) {
    // Outside the skill directory, because an agent also finds the skills in a subdirectory of it.
    const aside = `${target.skillRoot}.threadnote-old`;
    const present = yield* workflowPaths(target.skillRoot, receipt);
    const shell = userShell((yield* SystemInfo).platform);
    return yield* yield* restoredElsewhere('Pinned physical root differs.', file, receipt.skillRoot, target.skillRoot, [
      shell.makeDirectory(aside),
      shell.move(present, aside),
    ]);
  }
  if (receipt && receipt.layout !== target.layout) return yield* fail('invalid-state', 'Pinned physical root differs.');
  return {content, receipt};
});
