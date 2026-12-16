import {it as effectIt} from '@effect/vitest';
import * as BunServices from '@effect/platform-bun/BunServices';
import {Array as EffectArray, Effect, Fiber, Layer} from 'effect';
import {TestClock} from 'effect/testing';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {
  CommandCleanupUnconfirmed,
  CommandExecutor,
  CommandFailed,
  CommandOutputLimitExceeded,
  CommandTimedOut,
} from '@threadnote/platform/command';
import {makeReadDeadline} from '@threadnote/platform/read_deadline';
import {citationSystemInfoLayer} from '../helpers/citation-platform.js';
import {compileContextBriefWith} from '../../src/compiler.js';
import {unavailableContextBriefGraphEvidence} from '../../src/graph/evidence.js';
import {
  contextBriefLexicalPatterns,
  contextBriefLexicalRevParseFailure,
  contextBriefLexicalTaskWords,
  contextBriefTaskPaths,
  parseContextBriefLexicalGrepOutput,
  rankContextBriefLexicalHits,
  readContextBriefLexicalEvidence,
} from '../../src/lexical_evidence.js';
import {projectContextBrief} from '../../src/projector.js';
import type {ContextBriefLogicalResultV1, ContextBriefMemoryRetrievalV1} from '../../src/types.js';

const noMemory: ContextBriefMemoryRetrievalV1 = {
  candidates: [],
  consideredCandidates: 0,
  gaps: [],
  trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
};
const request = {
  budgetTokens: 1250,
  mode: 'brief',
  responseFormat: 'agent',
  scope: {kind: 'repository', callerCwd: '/workspace/editor'},
  task: 'Add a setting that limits the number of editor tabs per group',
} as const;

describe('Context Brief task paths', () => {
  it('reads path words without quotes, punctuation and line suffixes, and no URLs', () => {
    expect(
      contextBriefTaskPaths(
        'Change `services/alpha/src/a.ts:12:3`, "./libs/b.ts#run" (see https://example.com/x/y) and services/beta/. Not a.ts.',
      ),
    ).toEqual(['services/alpha/src/a.ts', './libs/b.ts#run', 'services/beta/']);
  });
});

describe('Context Brief lexical patterns', () => {
  it('joins nearby content words into camel and dotted patterns, never one common word alone', () => {
    const patterns = contextBriefLexicalPatterns(request.task);
    expect(patterns.length).toBeLessThanOrEqual(12);
    expect(patterns).toEqual(expect.arrayContaining(['editortab', 'editor.limit', 'editorgroup']));
    expect(patterns).not.toContain('editor');
    expect(patterns).not.toContain('limit');
  });

  it('puts explicit identifiers first', () => {
    expect(
      contextBriefLexicalPatterns('Rename `workbench.editor.limit` and perEditorGroup handling').slice(0, 2),
    ).toEqual(['workbench.editor.limit', 'pereditorgroup']);
  });

  it('takes a hyphenated or quoted token as written, before joined words', () => {
    expect(
      contextBriefLexicalPatterns('Sandbox blocks writes under extension-data and the "strict" flag').slice(0, 2),
    ).toEqual(['extension-data', 'strict']);
  });
});

describe('Context Brief lexical identity words', () => {
  it('excludes the product word from the task words', () => {
    const task = 'Where does intellij decide whether soft wraps are used for an editor?';
    expect(contextBriefLexicalTaskWords(task).words).toContain('intellij');
    expect(contextBriefLexicalTaskWords(task, new Set(['intellij'])).words).not.toContain('intellij');
  });
});

const taskWords = (words: readonly string[], explicit: readonly string[] = []) => ({
  explicit,
  identifiers: [],
  named: [],
  terms: [],
  words,
});

describe('Context Brief lexical hits', () => {
  it('parses git grep records, keeping a path with a line feed and dropping malformed records', () => {
    const output = EffectArray.join(
      [
        'src/a.ts\x0010\x00EditorTab',
        'odd\nname.ts\x002\x00tabGroup',
        'malformed line',
        'src/d.ts\x00zero\x00EditorTab',
      ],
      '\n',
    );
    expect(parseContextBriefLexicalGrepOutput(output)).toEqual([
      {line: 10, path: 'src/a.ts', text: 'EditorTab'},
      {line: 2, path: 'odd\nname.ts', text: 'tabGroup'},
    ]);
  });

  it('ranks files by the rare task words they cover, then by the most words one match joins', () => {
    const words = contextBriefLexicalTaskWords(request.task).words;
    expect(words).toEqual(['limit', 'editor', 'tab', 'group']);
    const matches = parseContextBriefLexicalGrepOutput(
      EffectArray.join(
        [
          // Many matches of the common words editor, tab and group only.
          'src/api.ts\x001\x00EditorTabGroup',
          'src/api.ts\x002\x00tabGroup',
          'src/api.ts\x003\x00EditorTab',
          'src/api2.ts\x001\x00EditorTabGroup',
          'src/api3.ts\x001\x00EditorGroup',
          // limit is rare: one file joins it with editor, one joins it in a single longer match.
          'src/observer.ts\x0040\x00EditorGroup',
          'src/observer.ts\x0036\x00editor.limit',
          'src/contribution.ts\x0094\x00limitEditorTab',
          'src/contribution.ts\x0095\x00EditorGroup',
        ],
        '\n',
      ),
    );
    const hits = rankContextBriefLexicalHits(matches, taskWords(words));
    expect(EffectArray.map(hits, hit => hit.path)).toEqual([
      'src/contribution.ts',
      'src/observer.ts',
      'src/api.ts',
      'src/api2.ts',
      'src/api3.ts',
    ]);
    // The named line covers the most task words, and terms keep their written case, rarest first.
    expect(hits[0]).toMatchObject({line: 94, rank: 0});
    expect(hits[1]).toMatchObject({line: 36, terms: ['editor.limit', 'EditorGroup']});
  });

  it('ranks a data file such as a language grammar after code, also when it covers more task words', () => {
    const matches = parseContextBriefLexicalGrepOutput(
      EffectArray.join(
        [
          'extensions/objective-c/syntaxes/objective-c.tmLanguage.json\x00303\x00BeforeStarting',
          'src/agentService.ts\x0012\x00starting',
          '',
        ],
        '\n',
      ),
    );
    expect(
      EffectArray.map(rankContextBriefLexicalHits(matches, taskWords(['before', 'starting'])), hit => hit.path),
    ).toEqual(['src/agentService.ts', 'extensions/objective-c/syntaxes/objective-c.tmLanguage.json']);
  });

  it('anchors a hit on an explicit identifier or three joined task words, never on two or in a data file', () => {
    const matches = parseContextBriefLexicalGrepOutput(
      EffectArray.join(
        [
          'src/pair.ts\x001\x00SandboxBlock',
          'src/nested.ts\x001\x00SandboxBlocks',
          'src/triple.ts\x001\x00SandboxBlockWriter',
          'src/explicit.ts\x001\x00extension-data',
          'syntaxes/lang.tmLanguage.json\x001\x00SandboxBlockWriter',
          '',
        ],
        '\n',
      ),
    );
    const words = taskWords(['sandbox', 'box', 'block', 'writer'], ['extension-data']);
    const hits = rankContextBriefLexicalHits(matches, words);
    expect(EffectArray.map(hits, hit => [hit.path, hit.anchored === true] as const).sort()).toEqual([
      ['src/explicit.ts', true],
      ['src/nested.ts', false],
      ['src/pair.ts', false],
      ['src/triple.ts', true],
      ['syntaxes/lang.tmLanguage.json', false],
    ]);
  });

  const hitsOfTask = (task: string, matches: readonly (readonly [string, number, string])[]) =>
    rankContextBriefLexicalHits(
      EffectArray.map(matches, ([path, line, text]) => ({line, path, text})),
      contextBriefLexicalTaskWords(task),
    );
  const rankTask = (task: string, matches: readonly (readonly [string, number, string])[]) =>
    EffectArray.map(hitsOfTask(task, matches), hit => `${hit.path}:${hit.line}`);

  it('keeps every line of a named identifier for the use site, apart from the shown line and texts', () => {
    const [hit] = hitsOfTask('renderBuiltUrl gets a filename without the include query', [
      ['src/build.ts', 1, 'renderBuiltUrl'],
      ['src/build.ts', 3, 'filenameInclude'],
      ['src/build.ts', 4, 'includeQuery'],
      ['src/build.ts', 5, 'filename.include'],
      ['src/build.ts', 6, 'filenameQuery'],
      ['src/build.ts', 8, 'renderBuiltUrl'],
      // Other files with the identifier make the four joined texts the rarer ones.
      ...EffectArray.makeBy(4, index => [`src/other${index}.ts`, 1, 'renderBuiltUrl'] as const),
    ]);
    expect(hit).toMatchObject({path: 'src/build.ts', useLines: [1, 8]});
    expect(hit?.terms).not.toContain('renderBuiltUrl');
    expect(hitsOfTask('filename include query', [['src/a.ts', 3, 'filenameInclude']])[0]).not.toHaveProperty(
      'useLines',
    );
  });

  it('ranks an example project between product source and tests unless the task names the example', () => {
    const matches = [
      ['playground/assets/config.js', 26, 'filename.include'],
      ['playground/assets/config.js', 45, 'renderBuiltUrl'],
      ['src/node/build.ts', 68, 'filename.include'],
      ['src/node/build.ts', 69, 'renderBuiltUrl'],
      ['test/build.ts', 4, 'filename.include'],
      ['test/build.ts', 5, 'renderBuiltUrl'],
    ] as const;
    const ranked = ['src/node/build.ts:69', 'playground/assets/config.js:45', 'test/build.ts:5'];
    expect(rankTask('renderBuiltUrl filename should include queries', matches)).toEqual(ranked);
    // "For example" introduces a detail. It asks for no example project.
    for (const phrase of ['for example', 'e.g.'])
      expect(rankTask(`renderBuiltUrl filename should include queries, ${phrase} a hash`, matches)).toEqual(ranked);
    // A word, a quoted word and a path each name the example. All files match the same terms, so only that separates them.
    for (const task of [
      'renderBuiltUrl filename should include queries in the playground',
      'renderBuiltUrl filename should include queries in `playground`',
      'fix playground/assets/config.js renderBuiltUrl filename include',
    ])
      expect(rankTask(task, matches)[0]).toBe('playground/assets/config.js:45');
  });

  it('puts the file that the task names by its path first on a tie', () => {
    expect(
      rankTask('fix playground/b.config.js, renderBuiltUrl is ignored', [
        ['packages/a.ts', 1, 'renderBuiltUrl'],
        ['playground/a.config.js', 1, 'renderBuiltUrl'],
        ['playground/b.config.js', 1, 'renderBuiltUrl'],
      ])[0],
    ).toBe('playground/b.config.js:1');
  });

  it('keeps a product whose package path holds an example word above its tests and documents', () => {
    const owner = 'java/org/springframework/samples/petclinic/owner';
    expect(
      rankTask('OwnerController pet visit fails', [
        ['docs/notes.md', 4, 'OwnerController'],
        [`src/test/${owner}/OwnerControllerTests.java`, 60, 'OwnerController'],
        [`src/main/${owner}/OwnerController.java`, 60, 'OwnerController'],
      ]),
    ).toEqual([
      `src/main/${owner}/OwnerController.java:60`,
      `src/test/${owner}/OwnerControllerTests.java:60`,
      'docs/notes.md:4',
    ]);
  });

  it('counts only code-shaped identifiers as named', () => {
    expect(
      contextBriefLexicalTaskWords(
        '`true` "name" package.json popupMenu.ts v5.1.0 renderBuiltUrl max_size OwnerController',
      ).named,
    ).toEqual(['renderbuilturl', 'max_size', 'ownercontroller']);
    expect(contextBriefLexicalTaskWords('`renderBuiltUrl()` is ignored').named).toEqual(['renderbuilturl']);
  });

  it('weighs a named identifier above words that only join by chance, never above much better coverage', () => {
    expect(
      rankTask('renderBuiltUrl filename should include queries', [
        ['src/css.ts', 1, 'fileName.include'],
        ['src/css.ts', 2, 'includeQuery'],
        ['src/build.ts', 3, 'fileName.include'],
        ['src/build.ts', 70, 'renderBuiltUrl'],
      ]),
    ).toEqual(['src/build.ts:70', 'src/css.ts:2']);
    const common = EffectArray.makeBy(6, index => [`src/util${index}.ts`, 40, 'editorGroup'] as const);
    expect(
      rankTask('editorGroup popup menu limit is ignored', [['src/popupMenu.ts', 12, 'popupMenuLimit'], ...common])[0],
    ).toBe('src/popupMenu.ts:12');
    // A change log that names the identifier stays below the source that uses it.
    expect(
      rankTask('renderBuiltUrl filename', [
        ['CHANGELOG.md', 900, 'renderBuiltUrl'],
        ['CHANGELOG.md', 901, 'filename'],
        ['src/build.ts', 70, 'renderBuiltUrl'],
      ])[0],
    ).toBe('src/build.ts:70');
  });

  it('puts code before its tests and documentation when the text matches tie', () => {
    const matches = parseContextBriefLexicalGrepOutput(
      EffectArray.join(
        [
          'docs/sandbox.md\x001\x00extension-data',
          'src/test/sandbox.test.ts\x001\x00extension-data',
          'src/sandbox.ts\x001\x00extension-data',
          '',
        ],
        '\n',
      ),
    );
    expect(EffectArray.map(rankContextBriefLexicalHits(matches, taskWords(['extension'])), hit => hit.path)).toEqual([
      'src/sandbox.ts',
      'src/test/sandbox.test.ts',
      'docs/sandbox.md',
    ]);
  });
});

describe('Context Brief lexical lane', () => {
  effectIt.effect('projects lexical hits as labeled text matches, separate from graph cards', () =>
    Effect.gen(function* () {
      let logical: ContextBriefLogicalResultV1 | undefined;
      let scanned: string | undefined;
      const brief = yield* compileContextBriefWith(
        {
          graphEvidence: () => Effect.succeed(unavailableContextBriefGraphEvidence('graph-ready-snapshot-missing', 1)),
          memoryEvidence: () => Effect.succeed(noMemory),
          lexicalEvidence: callerCwd =>
            Effect.sync(() => {
              scanned = callerCwd;
              return {
                gaps: [],
                hits: [
                  {
                    id: 'lexical:src/workbench.contribution.ts:494',
                    line: 494,
                    path: 'src/workbench.contribution.ts',
                    rank: 0,
                    terms: ['editor.limit'],
                  },
                ],
              };
            }),
          projection: (value, budget, format) =>
            Effect.sync(() => {
              logical = value;
              return projectContextBrief(value, budget, format);
            }),
        },
        request,
      );
      expect(scanned).toBe('/workspace/editor');
      expect(brief.structuredContent.graph.cards).toEqual([]);
      expect(brief.structuredContent.graph.lexical).toEqual([
        {line: 494, path: 'src/workbench.contribution.ts', terms: ['editor.limit']},
      ]);
      expect(brief.text).toContain('Text matches (untrusted lexical hits; not graph evidence)');
      expect(brief.text).toContain('src/workbench.contribution.ts:494');
      expect(logical?.graph.lexicalHits).toHaveLength(1);
    }),
  );

  effectIt.effect('a scan that outlives the shared deadline leaves a gap and the brief still completes', () =>
    Effect.gen(function* () {
      let logical: ContextBriefLogicalResultV1 | undefined;
      const fiber = yield* compileContextBriefWith(
        {
          graphEvidence: () => Effect.succeed(unavailableContextBriefGraphEvidence('graph-ready-snapshot-missing', 1)),
          memoryEvidence: () => Effect.succeed(noMemory),
          lexicalEvidence: () => Effect.never,
          projection: (value, budget, format) =>
            Effect.sync(() => {
              logical = value;
              return projectContextBrief(value, budget, format);
            }),
        },
        request,
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(5000);
      yield* Fiber.join(fiber);
      expect(logical?.coverage.gaps).toContain('lexical-scan-deadline');
      expect(logical?.graph.lexicalHits).toBeUndefined();
    }),
  );

  effectIt.effect('a workset brief never runs the repository text scan', () =>
    Effect.gen(function* () {
      let scans = 0;
      yield* compileContextBriefWith(
        {
          graphEvidence: () => Effect.succeed(unavailableContextBriefGraphEvidence('graph-ready-snapshot-missing', 0)),
          memoryEvidence: () => Effect.succeed(noMemory),
          lexicalEvidence: () =>
            Effect.sync(() => {
              scans += 1;
              return {gaps: [], hits: []};
            }),
        },
        {...request, scope: {kind: 'workset', name: 'linked-worktrees'}},
      );
      expect(scans).toBe(0);
    }),
  );
});

type FakeOutcome = 'matches' | 'none' | 'timeout' | 'output-limit' | 'cleanup' | 'not-a-checkout' | 'unsafe';

/** A Git stand-in: `rev-parse` answers first, then each scan answers by its pathspec. */
const fakeGit = (outcomes: {
  readonly index?: FakeOutcome;
  readonly config: FakeOutcome;
  readonly code: FakeOutcome;
  readonly revParseOutput?: string;
}) => {
  const calls: string[] = [];
  const grepArguments: (readonly string[])[] = [];
  const fields = (args: readonly string[]) => ({args, executable: 'git', message: 'fake'});
  const answer = (outcome: FakeOutcome, args: readonly string[], stdout: string) => {
    switch (outcome) {
      case 'matches':
        return Effect.succeed({exitCode: 0, stderr: '', stdout});
      case 'none':
        return Effect.fail(CommandFailed.make({...fields(args), exitCode: 1, stderr: '', stdout: ''}));
      case 'not-a-checkout':
        return Effect.fail(
          CommandFailed.make({
            ...fields(args),
            exitCode: 128,
            stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
            stdout: '',
          }),
        );
      case 'unsafe':
        return Effect.fail(
          CommandFailed.make({
            ...fields(args),
            exitCode: 128,
            stderr: "fatal: detected dubious ownership in repository at '/workspace/editor'\n",
            stdout: '',
          }),
        );
      case 'timeout':
        return Effect.fail(CommandTimedOut.make({...fields(args), timeoutMs: 1}));
      case 'output-limit':
        return Effect.fail(CommandOutputLimitExceeded.make({...fields(args), maxOutputBytes: 1}));
      case 'cleanup':
        return Effect.fail(CommandCleanupUnconfirmed.make(fields(args)));
    }
  };
  const executor = CommandExecutor.of({
    execute: (_executable, args) => {
      if (EffectArray.contains(args, 'rev-parse')) {
        calls.push('rev-parse');
        return answer(outcomes.index ?? 'matches', args, outcomes.revParseOutput ?? '/missing/lexical/index\n');
      }
      grepArguments.push(args);
      const config = EffectArray.contains(args, '*.xml');
      calls.push(config ? 'config' : 'code');
      return config
        ? answer(outcomes.config, args, 'res/actions.xml\x003\x00EditorPopupMenu\n')
        : answer(outcomes.code, args, 'src/menu.ts\x009\x00editorPopupMenu\n');
    },
    executeStreaming: () => Effect.die('not used'),
  });
  return {calls, executor, grepArguments};
};

describe('Context Brief lexical scan outcomes', () => {
  const read = (git: ReturnType<typeof fakeGit>, task = 'Add an action to the Editor popup menu') =>
    makeReadDeadline(5_000).pipe(
      Effect.flatMap(deadline => readContextBriefLexicalEvidence('/workspace/editor', task, deadline)),
      Effect.provideService(CommandExecutor, git.executor),
    );
  effectIt.layer(Layer.mergeAll(BunServices.layer, citationSystemInfoLayer))(effectIt => {
    effectIt.effect('leaves the repository product word out of the scan patterns', () =>
      Effect.gen(function* () {
        const git = fakeGit({
          config: 'matches',
          code: 'matches',
          revParseOutput: '/missing/lexical/index\n/x/intellij-community/.git\n',
        });
        yield* read(git, 'Where does intellij decide whether soft wraps are used for an editor?');
        const patterns = EffectArray.flatMap(git.grepArguments, args =>
          EffectArray.filter(args, (_, index) => args[index - 1] === '-e'),
        );
        expect(patterns.length).toBeGreaterThan(0);
        expect(EffectArray.some(patterns, pattern => EffectString.includes('intellij')(pattern))).toBe(false);
      }),
    );
    effectIt.effect('maps a timed-out or oversized code scan to its gap and keeps the configuration hits', () =>
      Effect.gen(function* () {
        const timedOut = yield* read(fakeGit({config: 'matches', code: 'timeout'}));
        expect(timedOut.gaps).toEqual(['lexical-code-scan-deadline']);
        expect(EffectArray.map(timedOut.hits, hit => hit.path)).toEqual(['res/actions.xml']);
        const oversized = yield* read(fakeGit({config: 'matches', code: 'output-limit'}));
        expect(oversized.gaps).toEqual(['lexical-code-scan-output-limit']);
      }),
    );

    effectIt.effect('treats exit 1 as no match and a directory outside Git as no scan, both without a gap', () =>
      Effect.gen(function* () {
        const none = yield* read(fakeGit({config: 'none', code: 'none'}));
        expect(none).toEqual({gaps: [], hits: []});
        const outside = fakeGit({index: 'not-a-checkout', config: 'matches', code: 'matches'});
        expect(yield* read(outside)).toEqual({gaps: [], hits: []});
        expect(outside.calls).toEqual(['rev-parse']);
      }),
    );

    effectIt.effect('reports a checkout that Git refuses or cannot read as a gap, never as no checkout', () =>
      Effect.gen(function* () {
        const unsafe = fakeGit({index: 'unsafe', config: 'matches', code: 'matches'});
        expect(yield* read(unsafe)).toEqual({gaps: ['lexical-scan-unsafe-repository'], hits: []});
        expect(unsafe.calls).toEqual(['rev-parse']);
        expect(contextBriefLexicalRevParseFailure('fatal: unable to read index\n')).toBe('lexical-scan-unavailable');
        expect(contextBriefLexicalRevParseFailure('')).toBe('lexical-scan-unavailable');
      }),
    );

    effectIt.effect('fails the read when a Git process exit is unconfirmed', () =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(read(fakeGit({config: 'matches', code: 'cleanup'})));
        expect(failure._tag).toBe('CommandCleanupUnconfirmed');
      }),
    );
  });
});
