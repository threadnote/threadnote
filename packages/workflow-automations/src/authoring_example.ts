import type {NativePlanBusinessContentSchema, NativeSpecBusinessContentSchema} from './authoring.js';

const spec: typeof NativeSpecBusinessContentSchema.Type = {
  title: 'Add a calculator',
  objective: 'Let a caller add two numbers.',
  requirements: [{id: 'add', behavior: 'add(a, b) returns the sum of two numbers.'}],
  context: {codeRefs: ['README.md'], evidenceRefs: [], note: ''},
  actors: ['Library caller'],
  inScope: ['Addition'],
  outOfScope: ['Other operations'],
  constraints: [],
  observations: ['The repository has no calculator.'],
  scenarios: [
    {id: 'sum', requirementIds: ['add'], given: 'Two numbers', when: 'add(2, 3) runs', then: 'It returns 5.'},
  ],
  assumptions: [{statement: 'Inputs are finite.', basis: 'The request names numbers only.', authority: 'agent'}],
  questions: [{id: 'rounding', question: 'Round the sum?', impact: 'Decimal results', disposition: 'deferred-to-plan'}],
  artifacts: [
    {
      id: 'api',
      kind: 'contract',
      title: 'Public API',
      summary: 'One exported function.',
      sections: [{heading: 'Signature', body: 'add(a: number, b: number): number'}],
    },
  ],
  review: {required: false, reason: 'Small and clear behavior.'},
};

const plan: typeof NativePlanBusinessContentSchema.Type = {
  title: 'Add a calculator',
  objective: 'Let a caller add two numbers.',
  requirements: [{id: 'add', behavior: 'add(a, b) returns the sum of two numbers.'}],
  context: {codeRefs: ['README.md'], evidenceRefs: [], note: ''},
  current: {
    summary: 'There is no calculator.',
    components: ['README'],
    contracts: [],
    diagram: 'flowchart LR\n  Caller --> README[README only]',
  },
  target: {
    summary: 'One module exports add.',
    components: ['Calculator module'],
    contracts: ['add(a, b)'],
    diagram: 'flowchart LR\n  Caller -->|a and b| Calc[Calculator module]\n  Calc -->|sum| Caller',
  },
  phases: [
    {
      id: 'calculator',
      title: 'Create the calculator',
      outcome: 'The module exports add.',
      dependsOn: [],
      affectedPaths: ['README.md'],
      newPaths: ['src/calculator.ts'],
      contracts: [],
      acceptance: [
        {
          id: 'add-works',
          criterion: 'add(2, 3) returns 5.',
          verification: 'Run the unit test.',
          requirementIds: ['add'],
        },
      ],
      safeBoundary: 'The new module has no callers.',
    },
  ],
  decisions: [
    {
      id: 'module',
      question: 'Where does add live?',
      selection: 'adapt',
      selected: 'A new module.',
      alternatives: [{id: 'inline', design: 'Put it in an existing file.', tradeoffs: 'It mixes concerns.'}],
      rationale: 'It keeps the change separate.',
      affectedPhases: ['calculator'],
      authority: 'orchestrator',
    },
  ],
  openQuestions: [],
  review: {required: false, reason: 'One small module.'},
};

/** A valid business content file for each document kind. A refused file returns the one for its kind. */
export const nativeAuthoringExamples = {spec, plan} as const;
