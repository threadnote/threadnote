import {Array as EffectArray} from 'effect';
import {describe, expect, it} from 'vitest';
import {CodeGraphScopeRoutingError} from '@threadnote/graph/scope/routing';
import {codeGraphProjectRetryCommands} from '../../src/code_graph/commands/project_retry.js';

const ambiguous = (names: readonly string[], candidates?: readonly string[]) =>
  CodeGraphScopeRoutingError.make({
    message: 'ambiguous',
    reason: 'ambiguous',
    projects: EffectArray.map(names, name => ({name, roots: [name]})),
    ...(candidates === undefined ? {} : {candidates}),
  });

describe('project retry commands', () => {
  it('puts the project before `--`, quotes names and prefers the candidates', () => {
    expect(
      codeGraphProjectRetryCommands(ambiguous(['web client', 'server', 'other'], ['web client', 'server']), [
        'graph',
        'query',
        '--',
        'a b',
      ]),
    ).toEqual([
      "threadnote graph query --project 'web client' -- 'a b'",
      "threadnote graph query --project server -- 'a b'",
    ]);
  });

  it('gives none when the invocation names a project', () => {
    expect(codeGraphProjectRetryCommands(ambiguous(['a', 'b']), ['graph', 'query', '--project=a'])).toEqual([]);
    expect(codeGraphProjectRetryCommands(ambiguous(['a', 'b']), ['graph', 'query', '--project', 'a'])).toEqual([]);
    expect(codeGraphProjectRetryCommands(ambiguous(['a', 'b']), ['graph', 'query', '--', '--project=a'])).toHaveLength(
      2,
    );
  });

  it('counts the projects that it does not show', () => {
    const commands = codeGraphProjectRetryCommands(ambiguous(['a', 'b', 'c', 'd', 'e', 'f', 'g']), ['graph', 'index']);
    expect(commands).toHaveLength(6);
    expect(commands[5]).toContain('and 2 more');
  });
});
