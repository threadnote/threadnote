import {Array as EffectArray, pipe} from 'effect';
import * as EffectString from 'effect/String';

const GRAPH_PACKAGES = ['packages/graph/test/', 'packages/semantic/test/'];
const GRAPH_TEST_NAME =
  /\/(?:[^/]*[.-])?(?:code-graph|manager-graph|context-prefinish|prefinish-stop-check)[.-][^/]*$|\/semantic[.-][^/]*$/u;

/**
 * True for a test file that tests only the code graph or a feature built on it. A test of memories or briefs that also
 * reads a graph is not one, and neither is a test of project lists or hook safety.
 *
 * @param {string} path
 */
export const isGraphTest = path =>
  EffectArray.some(GRAPH_PACKAGES, root => pipe(path, EffectString.startsWith(root))) || GRAPH_TEST_NAME.test(path);

/**
 * The selected targets without the test targets whose test files are all graph tests.
 *
 * @param {{
 *   inventory: readonly {label: string; kind: string; entries?: readonly string[]}[];
 *   selected: readonly string[];
 * }} input
 */
export const withoutGraphTargets = ({inventory, selected}) => {
  const graphOnly = new Set(
    EffectArray.map(
      EffectArray.filter(inventory, target => {
        const tests = EffectArray.filter(target.entries ?? [], path => /\.test\.tsx?$/u.test(path));
        return target.kind === 'test' && tests.length > 0 && EffectArray.every(tests, isGraphTest);
      }),
      target => target.label,
    ),
  );
  return EffectArray.filter(selected, label => !graphOnly.has(label));
};
