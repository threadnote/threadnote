import {it as effectIt} from '@effect/vitest';
import {Array as Arr, Effect, Option, Record as Rec} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {applyDevSkills, keptDevSkillsText, previewDevSkills, statusDevSkills} from '../../src/dev_skills/index.js';
import {
  consumerId,
  enablementJournalPath,
  homeIndexPath,
  parseReceipt,
  parseRuntimeIndex,
  pruneDeletedHomeEnrollments,
  readHomeIndex,
  receiptPath,
  runtimeIndexPath,
} from '../../src/dev_skills/registry.js';
import {devSkillsTestLayer, fixture, runShown, snapshot} from './service-fixture.js';
import {errorMessage} from '@threadnote/platform/errors';
import {userShell} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {withSetupMutationLock} from '../../src/setup/lock.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const selector = {agent: 'claude-code'};
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(TestClock.withLive, provideTestLayer(devSkillsTestLayer));
const enrollments = Effect.fn(function* (f: Effect.Success<ReturnType<typeof fixture>>) {
  return parseRuntimeIndex(JSON.parse(yield* f.fs.readFileString(runtimeIndexPath(f.path, f.runtime)))).enrollments;
});
const skillRoot = (f: Effect.Success<ReturnType<typeof fixture>>) => f.path.join(f.host, '.claude', 'skills');
const consumers = Effect.fn(function* (f: Effect.Success<ReturnType<typeof fixture>>) {
  return parseReceipt(JSON.parse(yield* f.fs.readFileString(receiptPath(f.path, skillRoot(f))))).consumers;
});
/** The next Threadnote version has other skill files. */
const changeVersion = (f: Effect.Success<ReturnType<typeof fixture>>) =>
  f.fs.writeFileString(f.path.join(f.source, 'config/agent-skills/dev-plan/references/notes.md'), 'Next version\n');
const putAside = (f: Effect.Success<ReturnType<typeof fixture>>, home: string) =>
  f.fs.rename(f.path.join(home, 'dev-skills'), f.path.join(home, 'dev-skills.old'));

describe('dev skills in a re-created home', () => {
  effectIt.effect('installs again after the home was deleted and re-created', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const first = yield* f.run(applyDevSkills(f.config, 'install', selector));
        yield* f.fs.remove(f.home, {recursive: true});
        yield* f.fs.makeDirectory(f.home, {mode: 0o700});
        const preview = yield* f.run(previewDevSkills(f.config, 'install', selector));
        expect(preview.issues).toEqual([]);
        const second = yield* f.run(applyDevSkills(f.config, 'install', selector));
        expect(second.consumerId).toBe(first.consumerId);
        expect(Rec.keys(yield* enrollments(f))).toEqual([first.consumerId]);
        expect(yield* f.fs.exists(homeIndexPath(f.path, f.home))).toBe(true);
      }),
    ),
  );

  effectIt.effect('names the steps for a copied home, and they do not change the original home', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const original = (yield* f.run(applyDevSkills(f.config, 'install', selector))).consumerId;
        const copy = f.path.join(f.root, "Copy of Ann's home");
        yield* f.fs.copy(f.home, copy);
        const config = {...f.config, agentContextHome: copy};
        const before = {home: yield* snapshot(f.home), skills: yield* snapshot(f.host)};
        const refused = yield* f.run(applyDevSkills(config, 'install', selector)).pipe(Effect.flip);
        const shell = userShell(f.system.platform);
        const workflows = f.path.join(copy, 'dev-skills');
        const command = shell.sequence([
          shell.move([workflows], `${workflows}.old`),
          `threadnote --home ${shell.quote(copy)} dev-skills install --agent claude-code --profile desktop --scope user`,
        ]);
        expect(refused).toMatchObject({
          code: 'moved-home',
          message: expect.stringContaining(command),
        });
        for (const part of [homeIndexPath(f.path, copy), `This home: ${copy}`, `other home: ${f.home}`])
          expect(refused).toMatchObject({message: expect.stringContaining(part)});
        expect(yield* snapshot(f.host)).toEqual(before.skills);
        yield* f.fs.rename(f.path.join(copy, 'dev-skills'), f.path.join(copy, 'dev-skills.old'));
        const {consumerId: added} = yield* f.run(applyDevSkills(config, 'install', selector));
        expect(Rec.keys(yield* enrollments(f)).sort()).toEqual([original, added].sort());
        expect(yield* snapshot(f.home)).toEqual(before.home);
        yield* f.run(applyDevSkills(config, 'remove', selector));
        const {targets} = yield* f.run(statusDevSkills(f.config));
        expect(targets).toMatchObject([{enabled: true, enrolled: true, installationState: 'current', issues: []}]);
      }),
    ),
  );

  effectIt.effect('enrolls a home that is a symbolic link by its real path', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const real = f.path.join(f.root, 'other-disk');
        yield* f.fs.makeDirectory(real);
        yield* f.fs.symlink(real, f.home);
        yield* f.run(applyDevSkills(f.config, 'install', selector));
        for (const agentContextHome of [f.home, real])
          expect((yield* f.run(statusDevSkills({...f.config, agentContextHome}))).targets).toMatchObject([
            {enrolled: true, issues: []},
          ]);

        // Both names use one setup lock.
        const lock = `${real}.setup-mutation.lock`;
        expect(yield* withSetupMutationLock(f.home, f.fs.exists(lock))).toBe(true);
      }),
    ),
  );

  effectIt.effect('replaces the entry of a home that became a symbolic link later', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const {consumerId: old} = yield* f.run(applyDevSkills(f.config, 'install', selector));
        const real = f.path.join(f.root, 'other-disk');
        yield* f.fs.rename(f.home, real);
        yield* f.fs.symlink(real, f.home);
        expect(yield* f.run(applyDevSkills(f.config, 'install', selector)).pipe(Effect.flip)).toMatchObject({
          code: 'moved-home',
        });
        yield* f.fs.rename(f.path.join(real, 'dev-skills'), f.path.join(real, 'dev-skills.old'));
        const {consumerId: added} = yield* f.run(applyDevSkills(f.config, 'install', selector));
        expect(added).not.toBe(old);
        expect(Rec.keys(yield* enrollments(f))).toEqual([added]);
      }),
    ),
  );

  for (const version of ['the same version', 'the next version'])
    effectIt.effect(`takes over the skill files of a moved home with ${version}, and removes them later`, () =>
      provide(
        Effect.gen(function* () {
          const f = yield* fixture();
          const {consumerId: old} = yield* f.run(applyDevSkills(f.config, 'install', selector));
          const moved = f.path.join(f.root, 'moved-home');
          yield* f.fs.rename(f.home, moved);
          const config = {...f.config, agentContextHome: moved};
          if (version === 'the next version') yield* changeVersion(f);
          expect(yield* f.run(applyDevSkills(config, 'install', selector)).pipe(Effect.flip)).toMatchObject({
            message: expect.stringContaining('were installed when this home had another path'),
          });
          yield* putAside(f, moved);
          const {consumerId: added} = yield* f.run(applyDevSkills(config, 'install', selector));
          expect(added).not.toBe(old);
          expect(Rec.keys(yield* consumers(f))).toEqual([added]);
          expect((yield* f.run(statusDevSkills(config))).targets).toMatchObject([
            {enrolled: true, installationState: 'current', issues: []},
          ]);
          yield* f.run(applyDevSkills(config, 'remove', selector));
          expect(yield* f.fs.exists(f.path.join(skillRoot(f), 'dev-plan', 'SKILL.md'))).toBe(false);
        }),
      ),
    );

  for (const rule of ['deleted', 'not connected'])
    effectIt.effect(`keeps the skill files of a home that is ${rule}`, () =>
      provide(
        Effect.gen(function* () {
          const f = yield* fixture();
          const disk = f.path.join(f.root, 'disk');
          const other = {...f.config, agentContextHome: f.path.join(disk, 'home')};
          yield* f.run(applyDevSkills(f.config, 'install', selector));
          yield* f.fs.makeDirectory(disk);
          const {consumerId: absent} = yield* f.run(applyDevSkills(other, 'install', selector));
          yield* f.fs.remove(disk, {recursive: true});
          // An empty folder can be the mount point of a disk.
          if (rule === 'not connected') yield* f.fs.makeDirectory(disk);
          yield* changeVersion(f);
          yield* f.run(applyDevSkills(f.config, 'update', selector));
          const removed = yield* f.run(applyDevSkills(f.config, 'remove', selector));
          const [kept, byHand] = yield* f.run(keptDevSkillsText(f.config, [removed], false));
          expect(kept).toContain(other.agentContextHome);
          for (const folder of ['dev-plan', '.threadnote-dev-skills'])
            expect(byHand).toContain(f.path.join(skillRoot(f), folder));
          expect(Rec.keys(yield* consumers(f))).toEqual([absent]);
          expect(yield* f.fs.exists(f.path.join(skillRoot(f), 'dev-plan', 'SKILL.md'))).toBe(true);
          expect(Rec.keys(yield* enrollments(f)).includes(absent)).toBe(rule === 'not connected');
        }),
      ),
    );

  effectIt.effect('keeps the original of a copied home when the original is not connected later', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const {consumerId: original} = yield* f.run(applyDevSkills(f.config, 'install', selector));
        const copy = f.path.join(f.root, 'copy');
        yield* f.fs.copy(f.home, copy);
        yield* putAside(f, copy);
        const config = {...f.config, agentContextHome: copy};
        yield* f.run(applyDevSkills(config, 'install', selector));
        yield* f.fs.remove(f.home, {recursive: true});
        yield* f.run(applyDevSkills(config, 'remove', selector));
        expect(Rec.keys(yield* consumers(f))).toEqual([original]);
      }),
    ),
  );

  effectIt.effect('replaces another version of the skill files of two absent homes, and keeps their entries', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const ids: string[] = [];
        for (const name of ['first', 'second']) {
          const absent = {...f.config, agentContextHome: f.path.join(f.root, name)};
          ids.push((yield* f.run(applyDevSkills(absent, 'install', selector))).consumerId);
        }
        for (const name of ['first', 'second']) yield* f.fs.remove(f.path.join(f.root, name), {recursive: true});
        yield* changeVersion(f);
        const {consumerId: added} = yield* f.run(applyDevSkills(f.config, 'install', selector));
        expect(Rec.keys(yield* consumers(f)).sort()).toEqual([...ids, added].sort());
        expect((yield* f.run(statusDevSkills(f.config))).targets).toMatchObject([
          {enrolled: true, installationState: 'current', issues: []},
        ]);
      }),
    ),
  );

  effectIt.effect('does not install deleted skill files for a new home while their owner is out of reach', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const disk = f.path.join(f.root, 'disk');
        const owner = {...f.config, agentContextHome: f.path.join(disk, 'home')};
        yield* f.fs.makeDirectory(disk);
        yield* f.run(applyDevSkills(owner, 'install', selector));
        yield* f.fs.rename(disk, `${disk}-away`);
        // An empty folder can be the mount point of a disk.
        yield* f.fs.makeDirectory(disk);
        yield* f.fs.remove(skillRoot(f), {recursive: true});
        const install = (home: typeof owner) =>
          f.run(applyDevSkills(home, 'install', selector, {reinstallMissingStore: true}));
        expect(String(yield* Effect.flip(install(f.config)))).toContain('missing-store install');
        yield* f.fs.remove(disk, {recursive: true});
        yield* f.fs.rename(`${disk}-away`, disk);
        yield* install(owner);
        yield* f.run(applyDevSkills(owner, 'remove', selector));
      }),
    ),
  );

  effectIt.effect('installs deleted skill files again when another home of the folder was deleted too', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const other = {...f.config, agentContextHome: f.path.join(f.root, 'deleted-home')};
        const {consumerId: own} = yield* f.run(applyDevSkills(f.config, 'install', selector));
        yield* f.run(applyDevSkills(other, 'install', selector));
        yield* f.fs.remove(other.agentContextHome, {recursive: true});
        yield* f.fs.remove(skillRoot(f), {recursive: true});
        yield* f.run(applyDevSkills(f.config, 'install', selector, {reinstallMissingStore: true}));
        expect(Rec.keys(yield* consumers(f))).toEqual([own]);
      }),
    ),
  );

  effectIt.effect('installs again for a home that comes back after its registry entry was removed', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const other = {...f.config, agentContextHome: f.path.join(f.root, 'other-home')};
        const {consumerId: own} = yield* f.run(applyDevSkills(f.config, 'install', selector));
        yield* f.run(applyDevSkills(other, 'install', selector));
        yield* f.fs.rename(f.home, `${f.home}-away`);
        yield* f.run(applyDevSkills(other, 'update', selector));
        yield* f.fs.rename(`${f.home}-away`, f.home);
        expect(Rec.keys(yield* enrollments(f))).not.toContain(own);
        const command = `threadnote --home ${userShell(f.system.platform).quote(f.home)} dev-skills install`;
        expect(String(yield* Effect.flip(f.run(applyDevSkills(f.config, 'remove', selector))))).toContain(command);
        yield* f.run(applyDevSkills(f.config, 'install', selector));
        expect(Rec.keys(yield* enrollments(f))).toContain(own);
        yield* f.run(applyDevSkills(f.config, 'remove', selector));
        expect(Rec.keys(yield* consumers(f))).not.toContain(own);
      }),
    ),
  );

  effectIt.effect('names a free folder when the home moved before', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.run(applyDevSkills(f.config, 'install', selector));
        let home = f.home;
        for (const name of ['second-home', 'third-home']) {
          const next = f.path.join(f.root, name);
          yield* f.fs.rename(home, next);
          home = next;
          const config = {...f.config, agentContextHome: home};
          const refused = yield* f.run(applyDevSkills(config, 'install', selector)).pipe(Effect.flip);
          expect(errorMessage(refused)).toContain('dev-skills install');
          const {message} = yield* f.run(readHomeIndex(config, 'uninstall')).pipe(Effect.flip);
          const command = /Run(?: in PowerShell)? `(mv .+?)`\. Then/u.exec(message)?.[1] ?? '';
          expect((yield* runShown(command)).exitCode).toBe(0);
          yield* changeVersion(f);
          const {consumerId: added} = yield* f.run(applyDevSkills(config, 'install', selector));
          expect(Rec.keys(yield* consumers(f))).toEqual([added]);
        }
      }),
    ),
  );

  effectIt.effect('keeps the skill files of the original when a copied home has another version', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const {consumerId: original} = yield* f.run(applyDevSkills(f.config, 'install', selector));
        const copy = f.path.join(f.root, 'copy');
        yield* f.fs.copy(f.home, copy);
        yield* putAside(f, copy);
        yield* changeVersion(f);
        const config = {...f.config, agentContextHome: copy};
        const before = yield* snapshot(f.host);
        expect(yield* f.run(applyDevSkills(config, 'install', selector)).pipe(Effect.flip)).toMatchObject({
          message: expect.stringContaining(
            `threadnote --home ${userShell(f.system.platform).quote(f.home)} dev-skills update --agent claude-code --profile desktop --scope user`,
          ),
        });
        expect(yield* snapshot(f.host)).toEqual(before);

        yield* f.run(applyDevSkills(f.config, 'update', selector));
        const {consumerId: added} = yield* f.run(applyDevSkills(config, 'install', selector));
        expect(Rec.keys(yield* consumers(f)).sort()).toEqual([original, added].sort());
      }),
    ),
  );

  effectIt.effect('names steps that work for skill files restored below another user directory', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.run(applyDevSkills(f.config, 'install', selector));
        // The restored user directory has the home, the skill files and the installation registry of the old one.
        const root = f.path.join(f.root, 'bob');
        for (const name of ['home', 'host', 'runtime']) {
          yield* f.fs.makeDirectory(root, {recursive: true});
          yield* f.fs.copy(f.path.join(f.root, name), f.path.join(root, name));
        }
        const bob = {
          ...f,
          home: f.path.join(root, 'home'),
          host: f.path.join(root, 'host'),
          runtime: f.path.join(root, 'runtime'),
        };
        const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          f.run(
            effect.pipe(
              Effect.provideService(SystemInfo, {
                ...f.system,
                homeDirectory: bob.host,
                environment: () => ({...f.environment, THREADNOTE_INSTALL_ROOT: bob.runtime}),
              }),
            ),
          );
        const config = {...f.config, agentContextHome: bob.home};
        const before = {home: yield* snapshot(f.home), host: yield* snapshot(f.host)};
        yield* putAside(f, bob.home);
        for (const expected of [runtimeIndexPath(f.path, bob.runtime), receiptPath(f.path, skillRoot(bob))]) {
          const refused = yield* run(applyDevSkills(config, 'install', selector)).pipe(Effect.flip);
          const message = errorMessage(refused);
          expect(message).toContain(expected);
          const command = /run(?: in PowerShell)? `(.+)` to put them aside/u.exec(message)?.[1] ?? '';
          expect(command).toMatch(/^(?:mkdir|mv|New-Item) /u);
          const result = yield* runShown(command);
          expect(result.exitCode).toBe(0);
        }
        yield* run(applyDevSkills(config, 'install', selector));
        expect((yield* run(statusDevSkills(config))).targets).toMatchObject([{enrolled: true, issues: []}]);
        expect({home: yield* snapshot(f.home), host: yield* snapshot(f.host)}).toEqual(before);
      }),
    ),
  );

  effectIt.effect('names uninstall steps, and no install step, for the uninstall of a moved home', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.run(applyDevSkills(f.config, 'install', selector));
        const moved = f.path.join(f.root, 'moved-home');
        yield* f.fs.rename(f.home, moved);
        const {message} = yield* f
          .run(readHomeIndex({...f.config, agentContextHome: moved}, 'uninstall'))
          .pipe(Effect.flip);
        const workflows = f.path.join(moved, 'dev-skills');
        expect(message).toContain(userShell(f.system.platform).move([workflows], `${workflows}.old`));
        expect(message).toContain('threadnote uninstall');
        expect(message).toContain(skillRoot(f));
        expect(message).not.toContain('dev-skills install');
      }),
    ),
  );

  effectIt.effect('still refuses a dangling link as the home', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const absent = f.path.join(f.root, 'not-mounted', 'home');
        yield* f.fs.symlink(absent, f.home);
        expect(yield* f.run(applyDevSkills(f.config, 'install', selector)).pipe(Effect.flip)).toMatchObject({
          code: 'unsafe-path',
        });
        expect(yield* f.fs.exists(f.path.dirname(absent))).toBe(false);
      }),
    ),
  );

  effectIt.effect('recovers every target of a re-created home', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const targets = [selector, {agent: 'codex'}];
        const ids = [];
        for (const target of targets) ids.push((yield* f.run(applyDevSkills(f.config, 'install', target))).consumerId);
        yield* f.fs.remove(f.home, {recursive: true});
        yield* f.fs.makeDirectory(f.home, {mode: 0o700});
        for (const target of targets) yield* f.run(applyDevSkills(f.config, 'install', target));
        expect(Rec.keys(yield* enrollments(f)).sort()).toEqual(ids.sort());
      }),
    ),
  );

  effectIt.effect('drops the registry entry of another deleted home on the next write', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const other = f.path.join(f.path.dirname(f.home), 'deleted-home');
        yield* f.run(applyDevSkills({...f.config, agentContextHome: other}, 'install', selector));
        yield* f.fs.remove(other, {recursive: true});
        yield* f.run(applyDevSkills(f.config, 'install', selector));
        const homes = Arr.map(Rec.values(yield* enrollments(f)), entry => entry.home);
        expect(homes).toEqual([f.home]);
      }),
    ),
  );

  // Each case registers a second, absent home next to the installed one, then runs a prune-only write.
  const pruneWithAbsentHome = Effect.fn(function* (
    f: Effect.Success<ReturnType<typeof fixture>>,
    home: (scratch: string) => string,
    prepare: (scratch: string) => Effect.Effect<void, unknown> = () => Effect.void,
  ) {
    yield* f.run(applyDevSkills(f.config, 'install', selector));
    const scratch = f.path.join(f.path.dirname(f.home), 'scratch');
    yield* f.fs.makeDirectory(scratch, {recursive: true});
    yield* f.fs.writeFileString(f.path.join(scratch, 'keep'), '');
    yield* prepare(scratch);
    const file = runtimeIndexPath(f.path, f.runtime);
    const index = JSON.parse(yield* f.fs.readFileString(file));
    const [entry] = Rec.values(parseRuntimeIndex(index).enrollments);
    const absent = {...entry, home: home(scratch)};
    const id = consumerId(absent);
    index.enrollments[id] = absent;
    yield* f.fs.writeFileString(file, JSON.stringify(index));
    const removed = yield* f.run(pruneDeletedHomeEnrollments(f.runtime));
    return {id, removed, kept: Rec.keys(yield* enrollments(f)).includes(id)};
  });

  effectIt.effect('prunes an absent home below an ordinary directory', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const result = yield* pruneWithAbsentHome(f, scratch => f.path.join(scratch, 'gone', 'home'));
        expect(result).toMatchObject({removed: 1, kept: false});
      }),
    ),
  );

  effectIt.effect('keeps an absent home on an unmounted volume, a mount point or behind a dangling link', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const container = process.platform === 'darwin' ? '/Volumes' : '/mnt';
        const cases = [
          {home: () => `${container}/threadnote-absent-volume-fixture/home`},
          {
            home: (scratch: string) => f.path.join(scratch, 'mount', 'home'),
            prepare: (scratch: string) => f.fs.makeDirectory(f.path.join(scratch, 'mount')),
          },
          {
            home: (scratch: string) => f.path.join(scratch, 'link', 'home'),
            prepare: (scratch: string) =>
              f.fs.symlink(f.path.join(scratch, 'unmounted-target'), f.path.join(scratch, 'link')),
          },
        ];
        for (const item of cases) {
          yield* f.fs.remove(f.path.join(f.path.dirname(f.home), 'scratch'), {recursive: true, force: true});
          const result = yield* pruneWithAbsentHome(f, item.home, item.prepare);
          expect(result).toMatchObject({removed: 0, kept: true});
        }
      }),
    ),
  );

  effectIt.effect('keeps every entry while an enrolled target has a pending journal', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const result = yield* pruneWithAbsentHome(
          f,
          scratch => f.path.join(scratch, 'gone', 'home'),
          () => f.fs.writeFileString(enablementJournalPath(f.path, f.home), '{}'),
        );
        expect(result).toMatchObject({removed: 0, kept: true});
      }),
    ),
  );

  effectIt.effect('skips the prune when a kept entry has an unreadable journal path', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const result = yield* pruneWithAbsentHome(
          f,
          scratch => f.path.join(scratch, 'gone', 'home'),
          scratch =>
            Effect.gen(function* () {
              // A second absent home behind a dangling link: kept, and its journal path is unsafe to read.
              yield* f.fs.symlink(f.path.join(scratch, 'unmounted-target'), f.path.join(scratch, 'link'));
              const file = runtimeIndexPath(f.path, f.runtime);
              const index = JSON.parse(yield* f.fs.readFileString(file));
              const [entry] = Rec.values(parseRuntimeIndex(index).enrollments);
              const linked = {...entry, home: f.path.join(scratch, 'link', 'home')};
              index.enrollments[consumerId(linked)] = linked;
              yield* f.fs.writeFileString(file, JSON.stringify(index));
            }),
        );
        expect(result).toMatchObject({removed: 0, kept: true});
      }),
    ),
  );

  effectIt.effect('names the registry, the home and a recovery step for a real disagreement', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const installed = yield* f.run(applyDevSkills(f.config, 'install', selector));
        const file = homeIndexPath(f.path, f.home);
        const index = JSON.parse(yield* f.fs.readFileString(file));
        delete index.targets[installed.consumerId];
        yield* f.fs.writeFileString(file, JSON.stringify(index));
        const preview = yield* f.run(previewDevSkills(f.config, 'install', selector));
        const message = Option.match(
          Arr.findFirst(preview.issues, issue => issue.code === 'incomplete'),
          {onNone: () => '', onSome: issue => issue.message},
        );
        expect(message).toContain(runtimeIndexPath(f.path, f.runtime));
        expect(message).toContain(f.home);
        expect(message).toContain('threadnote dev-skills status --agent claude-code');
      }),
    ),
  );
});
