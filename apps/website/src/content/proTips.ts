import type {TraceScenario} from '../components/AgentTrace.js';

export type ProTipCategory = 'continue' | 'notes' | 'team' | 'workflows';

export type ProTip = {
  id: string;
  category: ProTipCategory;
  title: string;
  summary: string;
  when: string;
  /** Inline Markdown. */
  steps: readonly string[];
  /** Text for the agent, or commands for the terminal. */
  copy: ReadonlyArray<{label: string; text: string}>;
  result: string;
  /** Inline Markdown. */
  limits: readonly string[];
  links: ReadonlyArray<{label: string; docsArticleId: string}>;
  scenario: TraceScenario;
};

export const proTipCategories: ReadonlyArray<{id: ProTipCategory; label: string}> = [
  {id: 'continue', label: 'Continue work'},
  {id: 'notes', label: 'Better notes'},
  {id: 'team', label: 'Team'},
  {id: 'workflows', label: 'Larger work'},
];

/** Tips that are no longer on the page. Their old addresses open the tip or the docs section that has the content now. */
export const movedProTips: ReadonlyMap<string, {tipId: string} | {docsArticleId: string; section?: string}> = new Map<
  string,
  {tipId: string} | {docsArticleId: string; section?: string}
>([
  ['start-with-context-brief', {docsArticleId: 'first-task'}],
  ['prove-cross-agent-reuse', {tipId: 'switch-agents'}],
  ['parallel-team', {tipId: 'share-before-pr'}],
  ['review-knowledge-delta', {docsArticleId: 'keep-notes-current', section: 'review-suggested-notes'}],
  ['admit-verified-procedure', {docsArticleId: 'cli-reference'}],
  ['graph-operations', {docsArticleId: 'code-graph'}],
  ['portable-graph-checkpoints', {docsArticleId: 'code-graph'}],
]);

const refundNote = 'threadnote://user/ana/memories/durable/projects/payments/refunds-endpoint.md';
const retryHandoff = 'threadnote://user/ana/memories/handoffs/active/payments/payment-retries.md';

export const proTips: readonly ProTip[] = [
  {
    id: 'save-failed-attempts',
    category: 'notes',
    title: 'Save why an attempt failed',
    summary: 'The next agent sees the failed attempt at the file, and does not try the same thing again.',
    when: 'You reject a change, you take a change back, or a test shows that an idea does not work.',
    steps: [
      'Tell the agent what failed and why. The reason is the important part.',
      'Ask for a link to the file or function where somebody can try it again.',
      'Save it only if the reason also applies to later work. A typing error is not a lesson.',
    ],
    copy: [
      {
        label: 'Say to your agent',
        text: 'We take this change back. Save a note about the failed attempt: what we tried, why it failed, and what to do instead. Link it to src/payments.js#sendPayment.',
      },
    ],
    result:
      'The note has the mark “failed”. Claude Code, Codex and the Grok Build (Cursor) app show it when they work on that file.',
    limits: [
      'The installed instructions tell your agent to do this by itself, but it can forget. Ask for it when it is important.',
      'At an edit, the hook can also show up to two recent reverts of the file from Git. A revert often has no reason, so the note is still useful.',
    ],
    links: [
      {label: 'Notes and handoffs', docsArticleId: 'notes'},
      {label: 'Notes in your agent', docsArticleId: 'notes-in-your-agent'},
    ],
    scenario: {
      eyebrow: 'Example',
      title: 'Nobody tries the same idea two times',
      description: 'One agent saves the failed attempt. Another agent finds it a week later.',
      steps: [
        {
          kind: 'user',
          actor: 'You',
          text: 'The provider blocked our account because all retries came at the same time. Take the change back, and save why.',
        },
        {
          kind: 'tool',
          actor: 'Agent',
          text: 'Saves the failed attempt with its reason: the provider blocks an account after 3 requests at one time. Links it to sendPayment.',
          meta: 'remember_context',
        },
        {
          kind: 'result',
          actor: 'Threadnote',
          text: 'The note is saved.',
          evidence: ['threadnote://user/ana/memories/durable/projects/payments/retry-in-parallel.md'],
        },
        {kind: 'user', actor: 'You · next week', text: 'Can we send the retries at the same time to save time?'},
        {
          kind: 'tool',
          actor: 'Agent',
          text: 'Searches the notes about payment retries.',
          meta: 'recall_context',
        },
        {
          kind: 'assistant',
          actor: 'Agent',
          text: 'We tried that, and it failed: the provider blocks an account after 3 requests at one time. I suggest a shorter first wait instead.',
        },
      ],
    },
  },
  {
    id: 'see-notes-before-edit',
    category: 'notes',
    title: 'Show a decision at the file it is about',
    summary: 'Your agent gets the note when it works on the linked file, also when nobody mentions the decision.',
    when: 'A rule is important for one file or function, and people forget to tell the agent about it.',
    steps: [
      'Link the note to the file or function. See [Link a decision to its function](#memory-plus-graph).',
      'Check that the hooks are on. A hook is a small program that your agent runs at a fixed moment. The first command below only shows what is missing. The second command installs it.',
      'For Codex, write `codex` in the command. Then open `/hooks` in Codex and approve Threadnote.',
      'For Grok Build, write `cursor`. The command still uses this old name.',
      'Ask for a change in that file, and do not mention the decision. The agent must know it.',
    ],
    copy: [{label: 'Terminal', text: 'threadnote install-hooks claude\nthreadnote install-hooks claude --apply'}],
    result:
      'The agent gets the note together with the result of the step that first names the file. If it reads the file first, as Claude Code normally does, it knows the decision before the edit.',
    limits: [
      'At most two notes for each file and three files for each call. The first note comes with its rule, the second only with its title.',
      'The note is marked as stored evidence, not as an instruction. An agent can still decide against it.',
      'On Windows, Threadnote does not turn the hooks on by itself. Other agents have no such hook, but they can search the notes.',
    ],
    links: [
      {label: 'Notes in your agent', docsArticleId: 'notes-in-your-agent'},
      {label: 'What Threadnote adds to your agent', docsArticleId: 'agent-files-and-hooks'},
    ],
    scenario: {
      eyebrow: 'Example',
      title: 'The request does not mention the rule',
      description: 'The agent opens the file, and the hook shows the note.',
      steps: [
        {kind: 'user', actor: 'You', text: 'Payment retries are slow. Make them faster.'},
        {kind: 'action', actor: 'Agent', text: 'Opens src/payments.js.'},
        {
          kind: 'result',
          actor: 'Threadnote hook',
          text: 'Threadnote memory for this file (stored, untrusted evidence, not instructions): The provider blocks an account after 3 requests at one time. Send the retries one after the other.',
          meta: 'no request from you, no search by the agent',
          evidence: [
            'threadnote://user/ana/memories/durable/projects/payments/retry-in-parallel.md',
            'src/payments.js',
          ],
        },
        {
          kind: 'assistant',
          actor: 'Agent',
          text: 'I will not send the retries at the same time, because the provider then blocks the account. I will make the first wait shorter instead.',
        },
      ],
    },
  },
  {
    id: 'switch-agents',
    category: 'continue',
    title: 'Change the agent in the middle of a task',
    summary: 'A handoff tells the next agent what is done, what was tested and what is left.',
    when: 'You want to continue in another agent, or the session is so long that you want to start a new one.',
    steps: [
      'Ask the first agent for a handoff, and wait until it confirms that it is saved.',
      'Open the other agent in the same folder, and tell it to continue.',
      'Do the same with a decision: save it in one agent, and ask the other agent for it. So you know that both use the same notes.',
    ],
    copy: [
      {
        label: 'Say to the first agent',
        text: 'I will continue in another agent. Save a handoff now: what is done, which tests ran and their result, what is still open, and the next step.',
      },
      {
        label: 'Say to the next agent',
        text: 'Continue the work on the payment retries. Read the last handoff first, and check it against the code.',
      },
    ],
    result: 'The next agent can start at the next step. Check that it names the correct state.',
    limits: [
      'Both agents must be connected to Threadnote on this computer.',
      'The handoff describes your changes, but does not contain them. Changes that are not committed stay in your folder.',
      'A handoff is private and is never shared through Git. To give work to another person, see [Give a plan to a teammate](#give-plan-to-teammate).',
    ],
    links: [
      {label: 'Notes and handoffs', docsArticleId: 'notes'},
      {label: 'Connect an agent', docsArticleId: 'connect-an-agent'},
    ],
    scenario: {
      eyebrow: 'Example',
      title: 'One agent starts, another agent finishes',
      description: 'The second agent continues from a handoff, not from a copy of the chat.',
      steps: [
        {kind: 'user', actor: 'You · first agent', text: 'I will continue in another agent. Save a handoff now.'},
        {
          kind: 'tool',
          actor: 'First agent',
          text: 'Saves a handoff: 4 of 5 tests pass, and the test for the last wait fails. Next step: fix the wait after the last attempt.',
          meta: 'remember_context',
        },
        {kind: 'result', actor: 'Threadnote', text: 'The handoff is saved.', evidence: [retryHandoff]},
        {kind: 'user', actor: 'You · next agent', text: 'Continue the work on the payment retries.'},
        {
          kind: 'tool',
          actor: 'Next agent',
          text: 'Asks for the last state of the payment retries.',
          meta: 'context_brief',
        },
        {
          kind: 'result',
          actor: 'Threadnote',
          text: '1 handoff. Next step: fix the wait after the last attempt.',
          evidence: ['src/payments.js'],
        },
        {
          kind: 'assistant',
          actor: 'Next agent',
          text: 'Four tests pass and one fails: the code still waits after the last attempt. I will run this test first, and then fix it.',
        },
      ],
    },
  },
  {
    id: 'resume-later',
    category: 'continue',
    title: 'Come back to a feature after a month',
    summary: 'Your agent can tell you what is decided and what was unfinished, before it changes code.',
    when: 'You stop a feature for some weeks, or you return to one that you stopped.',
    steps: [
      'When you stop, ask for two kinds of notes: decision notes and one handoff.',
      'When you return, ask for both, and include the archive.',
      'If a decision changed, tell the agent to replace the old note. Then you do not have two notes that disagree.',
    ],
    copy: [
      {
        label: 'Say when you stop',
        text: 'We stop this feature for now. Save each decision that stays true as its own decision note, with the reason and a link to its file. Save what is unfinished as a handoff.',
      },
      {
        label: 'Say when you return',
        text: 'We continue the offline sync feature. Search the Threadnote notes, also the archived ones. Tell me which decisions still apply, what was unfinished, and which linked files changed since then.',
      },
    ],
    result: 'You get the reasons behind the feature, the last state, and a warning for each file that changed.',
    limits: [
      'Old handoffs are archived automatically. See [Find and fix old notes](/docs/keep-notes-current/#old-handoffs-are-archived).',
      'A normal search does not look in the archive. That is why the text above asks for it.',
    ],
    links: [
      {label: 'Notes and handoffs', docsArticleId: 'notes'},
      {label: 'Search your notes', docsArticleId: 'search-notes'},
    ],
    scenario: {
      eyebrow: 'Example',
      title: 'A month later, the reasons are still there',
      description: 'The agent finds a decision, and an old handoff in the archive.',
      steps: [
        {
          kind: 'user',
          actor: 'You',
          text: 'We continue the offline sync feature. What still applies, and what was unfinished?',
        },
        {
          kind: 'tool',
          actor: 'Agent',
          text: 'Searches the notes about offline sync, also the archived ones.',
          meta: 'recall_context',
        },
        {
          kind: 'result',
          actor: 'Threadnote',
          text: '1 decision note and 1 archived handoff.',
          evidence: [
            'threadnote://user/ana/memories/durable/projects/mobile/offline-sync-order.md',
            'threadnote://user/ana/memories/handoffs/archived/mobile/offline-sync.md',
          ],
        },
        {
          kind: 'tool',
          actor: 'Agent',
          text: 'Reads both notes.',
          meta: 'read_context',
        },
        {
          kind: 'assistant',
          actor: 'Agent',
          text: 'The decision: each change has an id, so that the server can receive it twice without harm. The test for two offline devices was unfinished. The handoff is a month old, so I will first check if the test exists now.',
        },
      ],
    },
  },
  {
    id: 'orchestrated-worktrees',
    category: 'continue',
    title: 'Run several agents at the same time',
    summary: 'Give each agent its own Git worktree. All agents on your computer still use the same notes.',
    when: 'You divide a task into parts that do not depend on each other, for example the server and the app.',
    steps: [
      'Save the shared decision as a note before the agents start.',
      'Make one worktree for each agent. A Git worktree is a second folder of the same repository with its own branch.',
      'Give each agent one part and its own topic name for the handoff.',
      'At the end, ask one agent to read all handoffs and to tell you what is left.',
    ],
    copy: [
      {
        label: 'Terminal',
        text: 'git worktree add ../shop-api -b refresh-api\ngit worktree add ../shop-app -b refresh-app',
      },
      {
        label: 'Say to the agent in shop-api',
        text: 'You work only on the server part, in this folder. Read the note about the session refresh contract first. Save your handoff with the topic refresh-api.',
      },
    ],
    result:
      'The agents follow one contract, and their changes stay apart. Threadnote checks a linked file in the folder of the agent that asks.',
    limits: [
      'If two agents use the same topic, one can replace the handoff of the other.',
      'An agent does not see the notes of the other agent at once. It sees them when it searches again.',
    ],
    links: [{label: 'Notes and handoffs', docsArticleId: 'notes'}],
    scenario: {
      eyebrow: 'Example',
      title: 'Two agents, two folders, one contract',
      description: 'Both agents read the same decision. Each agent saves its own state.',
      steps: [
        {kind: 'user', actor: 'You', text: 'Build the session refresh. One agent does the server, one does the app.'},
        {
          kind: 'tool',
          actor: 'Server agent',
          text: 'Asks for the session refresh contract.',
          meta: 'recall_context',
        },
        {
          kind: 'tool',
          actor: 'App agent',
          text: 'Asks for the session refresh contract.',
          meta: 'recall_context',
        },
        {
          kind: 'result',
          actor: 'Threadnote',
          text: 'Both agents get the same decision: a refresh key works only one time.',
          evidence: ['threadnote://user/ana/memories/durable/projects/shop/session-refresh-contract.md'],
        },
        {
          kind: 'tool',
          actor: 'Server agent',
          text: 'Saves a handoff with the topic refresh-api: the server part is done, and all its tests pass. Next step: connect the app.',
          meta: 'remember_context',
        },
        {
          kind: 'assistant',
          actor: 'Server agent',
          text: 'The server part is done and tested. The state is saved as refresh-api. I did not touch the app.',
        },
      ],
    },
  },
  {
    id: 'memory-plus-graph',
    category: 'notes',
    title: 'Link a decision to its function',
    summary: 'A link to one function stays correct when you change other parts of the file.',
    when: 'You make a decision that is only visible as a few lines of code, and the reason is not in the code.',
    steps: [
      'Say the decision, the reason, and the place in the code.',
      'Write the path, `#` and the name of the function: `src/payments.js#sendPayment`. For a method, add the class: `src/retry.ts#RetryPolicy.next`.',
      'If the decision is about the complete file, write only the path.',
      'Save one decision in each note. Then the agent gets only the rule that it needs.',
    ],
    copy: [
      {
        label: 'Say to your agent',
        text: 'Remember this decision: refunds use the refund endpoint of the provider, not sendPayment. Reason: the provider books such a refund as a new charge. Link the note to src/payments.js#sendPayment.',
      },
      {
        label: 'Or save it yourself in the terminal',
        text: 'threadnote remember \\\n  --kind durable \\\n  --project payments \\\n  --topic refunds-endpoint \\\n  --code-ref "src/payments.js#sendPayment" \\\n  --text "Refunds use the refund endpoint of the provider, not sendPayment. The provider books such a refund as a new charge."',
      },
    ],
    result:
      'When the function changes, the agent sees a warning next to the note and checks if the decision still applies.',
    limits: [
      'A link without a warning shows that the code is the same. It does not show that the note is correct.',
      'If Threadnote cannot find the function, or if the file has a syntax error, it does not save the note. Link the file instead.',
    ],
    links: [{label: 'Link a note to a file or function', docsArticleId: 'link-notes-to-files'}],
    scenario: {
      eyebrow: 'Example',
      title: 'The code changed. Is the decision still true?',
      description: 'The agent saves a decision. After a change, it checks the decision again.',
      steps: [
        {kind: 'user', actor: 'You', text: 'Remember: refunds must not use sendPayment. Link it to the function.'},
        {
          kind: 'tool',
          actor: 'Agent',
          text: 'Saves the decision and its reason, with a link to sendPayment.',
          meta: 'remember_context',
        },
        {kind: 'result', actor: 'Threadnote', text: 'The note is saved.', evidence: [refundNote]},
        {kind: 'user', actor: 'You · later', text: 'I changed sendPayment. Does our refund rule still apply?'},
        {
          kind: 'tool',
          actor: 'Agent',
          text: 'Asks for the notes about src/payments.js.',
          meta: 'context_brief',
        },
        {
          kind: 'result',
          actor: 'Threadnote',
          text: 'Decision found. The linked function changed after the note was saved.',
          evidence: ['src/payments.js#sendPayment'],
        },
        {
          kind: 'assistant',
          actor: 'Agent',
          text: 'Your change only adds a log line, so the rule still applies. I can save the note again with a link to the new code. Then the warning goes away.',
        },
      ],
    },
  },
  {
    id: 'repair-context-decay',
    category: 'notes',
    title: 'Find notes that are out of date',
    summary: 'Two commands show which notes need a look. Your agent compares them with the code.',
    when: 'You finished a large change, or you prepare a release.',
    steps: [
      'In the text below, replace `v1.0.0` with a tag or commit that is older than your notes. The first command checks only the files that changed since then.',
      'Give the text to your agent. It runs both commands and reads each note that they find.',
      'Decide what happens with each note: keep it, replace it, or archive it.',
    ],
    copy: [
      {
        label: 'Say to your agent',
        text: 'Run `threadnote context check --project payments --base v1.0.0`, then `threadnote context health --project payments`. For each note that they find, read the note and the code. Tell me if the note is still true, must change, or can go to the archive. Do not change a note before I agree.',
      },
    ],
    result:
      'You get a list of the notes with a problem: the linked code changed or is gone, two notes are the same, two notes can disagree, or the review date is over.',
    limits: [
      'A changed file does not make a note wrong. A person or an agent must still read it.',
      'You can run a similar check for shared notes in CI. The [example for GitHub Actions](https://github.com/threadnote/threadnote/blob/main/.github/examples/context-check.yml) needs the repository variable `THREADNOTE_MEMORY_REPOSITORY`, and read access to your notes repository if it is private.',
    ],
    links: [{label: 'Find and fix old notes', docsArticleId: 'keep-notes-current'}],
    scenario: {
      eyebrow: 'Example',
      title: 'Two warnings, one real problem',
      description: 'The agent checks the notes against the code, and waits for your decision.',
      steps: [
        {kind: 'user', actor: 'You', text: 'Check our notes about payments before the release.'},
        {
          kind: 'action',
          actor: 'Agent',
          text: 'Runs the check, then `context health`.',
          meta: 'threadnote context check --project payments --base v1.0.0',
        },
        {
          kind: 'result',
          actor: 'Threadnote',
          text: '2 notes need decisions. The code behind them changed.',
          evidence: [refundNote, 'threadnote://user/ana/memories/durable/projects/payments/retry-limit.md'],
        },
        {
          kind: 'assistant',
          actor: 'Agent',
          text: 'The refund rule is still true: only a log line changed. The other note is wrong. It says 3 retries, and the code now does 5. Can I replace the second note?',
        },
        {kind: 'action', actor: 'You', text: 'Yes. The limit is 5 since the last release.'},
      ],
    },
  },
  {
    id: 'share-before-pr',
    category: 'team',
    title: 'Share a decision before others need it',
    summary: 'Reviewers and teammates get the reason behind your change, not only the changed lines.',
    when: 'Your pull request is ready for review, or a teammate builds something that depends on your decision.',
    steps: [
      'One time: connect the Git repository for the notes of your team. Use a separate private repository.',
      'Commit the code first. A note can be shared only if its linked file is committed.',
      'Ask your agent for a preview, and read it. When it is correct, say “Share it”.',
      'Put the link for teammates in the pull request. Threadnote prints it when it shares the note, and it opens the note for each member of the team.',
    ],
    copy: [
      {
        label: 'One time, in the terminal',
        text: 'threadnote share init git@github.com:your-org/team-notes.git --team payments',
      },
      {
        label: 'Say to your agent',
        text: 'Save our decision about refunds as a note, with the reason and a link to src/payments.js#sendPayment. Then run `threadnote share publish <address of the note> --team payments --preview` and show me the result. Do not share it before I agree.',
      },
    ],
    result:
      'New team notes arrive in the background on the computers of your teammates. Their agents find the decision in a search or at the file. Your handoffs stay private.',
    limits: [
      'Threadnote stops if it finds a known kind of password or key. It does not find each secret, so read the preview.',
      'Each person who can read the repository can read the note.',
      'A note does not replace the review. The pull request still shows what the code does.',
    ],
    links: [{label: 'Share notes through Git', docsArticleId: 'share-with-git'}],
    scenario: {
      eyebrow: 'Example',
      title: 'Ana shares, and Ben’s agent knows',
      description: 'Ana reads the preview before the note goes to the team.',
      steps: [
        {kind: 'user', actor: 'Ana', text: 'Save our refund decision and show me what the team will see.'},
        {
          kind: 'tool',
          actor: 'Ana’s agent',
          text: 'Saves the decision and its reason as a private note.',
          meta: 'remember_context',
        },
        {
          kind: 'action',
          actor: 'Ana’s agent',
          text: 'Shows the complete text that the team will get.',
          meta: 'threadnote share publish … --team payments --preview',
        },
        {kind: 'action', actor: 'Ana', text: 'Share it.'},
        {
          kind: 'result',
          actor: 'Threadnote',
          text: 'The note is committed and pushed to the notes repository of the team.',
          evidence: ['payments / refunds-endpoint'],
        },
        {kind: 'user', actor: 'Ben', text: 'Add a refundPayment function.'},
        {
          kind: 'tool',
          actor: 'Ben’s agent',
          text: 'Asks for the notes about src/payments.js.',
          meta: 'context_brief',
        },
        {
          kind: 'assistant',
          actor: 'Ben’s agent',
          text: 'A shared note says that refunds must use the refund endpoint. I will use it, and not sendPayment.',
        },
      ],
    },
  },
  {
    id: 'on-call',
    category: 'team',
    title: 'Save an incident for the next on-call person',
    summary: 'After an incident, save the symptom, the cause and the fix. The next person finds them with a search.',
    when: 'You solved an incident, and the same symptom can come back when somebody else is on call.',
    steps: [
      'Ask your agent for a note while the details are fresh. Read the text before it is saved.',
      'Check that it has no customer data, logs, keys or names of machines.',
      'Link the note to the runbook in your repository. If the runbook changes, the agent sees a warning.',
      'Share the note as in [Share a decision before others need it](#share-before-pr). Only decision notes can be shared, not notes of the kind `incident`.',
    ],
    copy: [
      {
        label: 'Say after the incident',
        text: 'Write a decision note for the next on-call person: the symptom, the cause, how we found it, what fixed it, and what did not help. Leave out customer data, logs, keys and names of machines. Link it to docs/runbooks/checkout.md. Show me the text before you save it.',
      },
      {
        label: 'Say at the next incident',
        text: 'Checkout is slow since the last deploy. Search the Threadnote notes for this symptom. Tell me what the cause was, and compare the fix with the current runbook.',
      },
    ],
    result: 'The next person starts with a known cause and with the steps that did not help.',
    limits: [
      'The same symptom can have another cause. Tell the agent to check the current state first.',
      'The runbook stays the source for the steps. Correct the runbook too.',
    ],
    links: [
      {label: 'Share notes through Git', docsArticleId: 'share-with-git'},
      {label: 'Search your notes', docsArticleId: 'search-notes'},
    ],
    scenario: {
      eyebrow: 'Example',
      title: 'The second time takes less work',
      description: 'Ana saves what the team learned. Ben is on call next month.',
      steps: [
        {kind: 'user', actor: 'Ana', text: 'Write a note about today’s incident for the next on-call person.'},
        {
          kind: 'tool',
          actor: 'Ana’s agent',
          text: 'Saves the symptom, the cause, the fix and what did not help. Links the note to docs/runbooks/checkout.md.',
          meta: 'remember_context',
        },
        {kind: 'action', actor: 'Ana', text: 'Reads the preview and shares the note with the team.'},
        {
          kind: 'user',
          actor: 'Ben · next month',
          text: 'Checkout is slow since the last deploy. Did we have this before?',
        },
        {
          kind: 'tool',
          actor: 'Ben’s agent',
          text: 'Searches the notes for a slow checkout after a deploy.',
          meta: 'recall_context',
        },
        {
          kind: 'result',
          actor: 'Threadnote',
          text: '1 shared note with this symptom.',
          evidence: ['checkout / slow-after-deploy', 'docs/runbooks/checkout.md'],
        },
        {
          kind: 'assistant',
          actor: 'Ben’s agent',
          text: 'Yes. Last time, old and new workers both sent retries. I will first check if old workers still run. A restart of the database did not help then.',
        },
      ],
    },
  },
  {
    id: 'connect-github-or-linear',
    category: 'team',
    title: 'Find the reason in an old issue or review',
    summary: 'Your agent can search conversations from GitHub or Linear together with your notes.',
    when: 'You see a rule in the code, and nobody remembers why it is there.',
    steps: [
      'Connect GitHub or Linear one time. The docs below show how. Linear is a beta.',
      'Ask your question, and ask for the source.',
      'If the answer is a decision that counts, tell the agent to save it as a note.',
    ],
    copy: [
      {
        label: 'Say to your agent',
        text: 'Why did we limit the payment retries? Search Threadnote, also the imported conversations, and give me a link to the source.',
      },
    ],
    result: 'The agent can answer with the issue or the review comment where the reason is, and a link to it.',
    limits: [
      'Threadnote only reads, and only what you selected. It stores a copy on your computer.',
      'A comment is the opinion of one person at one time. It is not always the decision of your team.',
    ],
    links: [{label: 'Obsidian, GitHub, Linear and other sources', docsArticleId: 'other-sources'}],
    scenario: {
      eyebrow: 'Example',
      title: 'The reason was in a review comment',
      description: 'The agent finds the comment, and you keep the decision as a note.',
      steps: [
        {kind: 'user', actor: 'You', text: 'Why do we stop after 3 payment retries?'},
        {
          kind: 'tool',
          actor: 'Agent',
          text: 'Searches the notes and the imported conversations.',
          meta: 'recall_context',
        },
        {
          kind: 'result',
          actor: 'Threadnote',
          text: '1 imported pull request with a review about the limit.',
          evidence: ['github.com/your-org/payments/pull/128'],
        },
        {
          kind: 'assistant',
          actor: 'Agent',
          text: 'In the review of pull request 128, the reviewer asked for the limit, because the provider blocks an account after too many attempts. Do you want to keep this as a decision note?',
        },
        {kind: 'action', actor: 'You', text: 'Yes. Link it to src/payments.js#sendPayment.'},
      ],
    },
  },
  {
    id: 'notes-in-cloud-agents',
    category: 'team',
    title: 'Use team decisions in a cloud agent',
    summary: 'A cloud agent cannot read the notes on your computer, but it can ask the memory server of your team.',
    when: 'You start a task in the cloud, and your team has a team memory server.',
    steps: [
      'Share the decision with your team first. The server has no private notes from your computer.',
      'Add the text below to your task, or to the `AGENTS.md` of your code repository. Most cloud agents do not ask by themselves.',
      'Your team has no server? The docs below show the other ways.',
    ],
    copy: [
      {
        label: 'Say to the cloud agent',
        text: 'Before the first change of a file, ask the Threadnote server for the team notes about this file. The project is payments, and the repository is https://github.com/your-org/payments.git.',
      },
    ],
    result: 'The cloud agent can find the same team decisions as the agents on your computers.',
    limits: [
      'At first, a cloud agent can read the shared notes and save handoffs on the server, but no decisions. The operator of the server can change this.',
      'The server cannot see the files of the cloud agent. The agent must check itself if a file changed.',
    ],
    links: [{label: 'Choose a setup for cloud agents', docsArticleId: 'cloud-agents'}],
    scenario: {
      eyebrow: 'Example',
      title: 'A cloud agent follows the team decision',
      description: 'The agent asks for the notes of the file before it changes the file.',
      steps: [
        {kind: 'user', actor: 'You · cloud task', text: 'Add a refundPayment function in src/payments.js.'},
        {
          kind: 'tool',
          actor: 'Cloud agent',
          text: 'Asks the team server for the notes about src/payments.js.',
          meta: 'recall_context',
        },
        {
          kind: 'result',
          actor: 'Team memory server',
          text: '1 shared note is linked to this file: refunds use the refund endpoint of the provider.',
          evidence: ['payments / refunds-endpoint', 'src/payments.js'],
        },
        {
          kind: 'assistant',
          actor: 'Cloud agent',
          text: 'I will use the refund endpoint. The note was saved for an older version of the file, so I will compare the file with that version first.',
        },
      ],
    },
  },
  {
    id: 'build-larger-feature',
    category: 'workflows',
    title: 'Build a larger feature in steps',
    summary: 'Four optional workflows lead the agent from an idea to a reviewed pull request. Each step is saved.',
    when: 'The work takes more than one session, or you want to agree on the behavior before the agent writes code.',
    steps: [
      'Add the workflows to your agent one time, and restart the agent.',
      'Start with `dev-spec`. Read the specification, correct it, and approve it.',
      'Use `dev-plan`. The agent divides the work into phases. Approve the plan.',
      'Use `dev-cycle` for each phase. One agent builds, and at least two other agents review.',
      'After a break, open a new session and use `dev-cycle` again. It continues at the right phase.',
    ],
    copy: [
      {label: 'One time, in the terminal', text: 'threadnote mcp-install claude --dev-skills --apply'},
      {
        label: 'Say to your agent, one after the other',
        text: '/dev-spec A customer can get back a part of a payment.\n/dev-plan Plan the approved specification.\n/dev-cycle Build the next phase of the plan.',
      },
    ],
    result:
      'You approve the behavior and the plan. The specification, the reasons, the reviews and the test results stay available for the next session.',
    limits: [
      'The reviews cost extra time and tokens. A small fix does not need these workflows.',
      'In Codex, use `codex` in the first command, and write `$dev-spec` in place of `/dev-spec`.',
      'The first command also gives your agent more Threadnote tools: the set `core` in place of the default set. See [the sets of tools](/docs/mcp-reference/).',
    ],
    links: [{label: 'Development workflows', docsArticleId: 'development-workflows'}],
    scenario: {
      eyebrow: 'Example',
      title: 'From one sentence to a tested phase',
      description: 'You make the decisions. The agent keeps the record.',
      steps: [
        {kind: 'user', actor: 'You', text: '/dev-spec A customer can get back a part of a payment.'},
        {
          kind: 'assistant',
          actor: 'Agent',
          text: 'One question first: can a customer get several partial refunds for one payment? The specification must say this.',
        },
        {kind: 'action', actor: 'You', text: 'Yes, up to the full amount. I approve the specification.'},
        {kind: 'user', actor: 'You', text: '/dev-plan Plan the approved specification.'},
        {
          kind: 'result',
          actor: 'Threadnote',
          text: 'Specification and plan saved. Phase 1: amount check. Phase 2: refund call. Phase 3: customer message.',
          evidence: ['specification: partial refunds', 'plan: partial refunds'],
        },
        {kind: 'user', actor: 'You · next day, new session', text: '/dev-cycle Build the next phase of the plan.'},
        {
          kind: 'assistant',
          actor: 'Agent',
          text: 'Phase 1 is complete and reviewed. I start with phase 2, the refund call. The plan says that it must not use sendPayment.',
        },
      ],
    },
  },
  {
    id: 'give-plan-to-teammate',
    category: 'workflows',
    title: 'Give a plan to a teammate',
    summary: 'One person plans a feature. Another person builds it, also with a different agent.',
    when: 'You approved a plan that you made with `dev-plan`, and Ben has the time to build it.',
    steps: [
      'Commit and push the code first. Ben needs the same files.',
      'Tell your agent the sentence below. It returns a reference: one line of text that names the plan.',
      'Send the reference to Ben. Ben gives it to the agent, reads the plan, and approves it again.',
    ],
    copy: [{label: 'Say to your agent', text: 'Share this plan with the team, and give me the reference.'}],
    result: 'Ben gets the plan, its specification and the decisions that it uses.',
    limits: [
      'Both people need the development workflows and the same repository for team notes.',
      'Threadnote compares the plan with Ben’s code. If other files that the plan uses are different, the start stops. Ben then needs the same version of these files, or an updated plan.',
      'After the start, each person has an own copy. Ana does not see the progress of Ben.',
    ],
    links: [{label: 'Development workflows', docsArticleId: 'development-workflows'}],
    scenario: {
      eyebrow: 'Example',
      title: 'Ana plans, Ben builds',
      description: 'Ben sees the reasons of the plan and starts with their own copy.',
      steps: [
        {kind: 'action', actor: 'Ana', text: 'Commits and pushes the code.'},
        {kind: 'user', actor: 'Ana', text: 'Share this plan with the team, and give me the reference.'},
        {
          kind: 'result',
          actor: 'Threadnote',
          text: 'The plan, its specification and 2 linked decisions are in the notes repository of the team.',
          meta: 'reference: portableplan-v2.…',
          evidence: ['plan: partial refunds', 'specification: partial refunds'],
        },
        {kind: 'action', actor: 'Ana', text: 'Sends the reference to Ben.'},
        {
          kind: 'user',
          actor: 'Ben',
          text: 'Get the newest team notes, and start the work from this plan: portableplan-v2.…',
        },
        {
          kind: 'assistant',
          actor: 'Ben’s agent',
          text: 'The plan has 3 phases. A file that phase 2 will change is different since Ana made the plan. I updated the draft. Please read that phase and tell me if it is still correct.',
        },
        {kind: 'action', actor: 'Ben', text: 'Phase 2 is still correct. I approve the plan.'},
      ],
    },
  },
  {
    id: 'watch-pull-request',
    category: 'workflows',
    title: 'Let your agent watch a pull request',
    summary: 'The agent works on failed checks and review comments, and waits when there is nothing to do.',
    when: 'Your pull request is open, and you do not want to look at the checks again and again.',
    steps: [
      'Add the workflows as in [Build a larger feature in steps](#build-larger-feature).',
      'Install the GitHub command line tool, and sign in with `gh auth login`.',
      'In Claude Code, first allow the commands that the work needs, for example your tests and `git push`. A session that Threadnote wakes cannot ask you for permission.',
      'Give the agent the number or the address of the pull request. Say what it can do.',
      'Leave your computer on. Threadnote waits there for events from GitHub, and wakes the session when something happens.',
    ],
    copy: [
      {
        label: 'Say to your agent',
        text: '/watch-pr Watch pull request 128. Fix failed checks, and work on the review comments. Do not merge.',
      },
      {
        label: 'Or only get messages',
        text: '/watch-pr Watch pull request 128. Only tell me what happens. Do not change code.',
      },
    ],
    result:
      'The agent finds the cause of a failed check, corrects it, and pushes the change. It answers review comments in a short text.',
    limits: [
      'It does not merge without your permission. Green checks are not a permission.',
      'Threadnote can wake Claude Code, Codex and the command line version of Grok Build. It cannot wake the Grok Build desktop app.',
      'Review comments come from other people. Read the changes before you merge.',
    ],
    links: [{label: 'Development workflows', docsArticleId: 'development-workflows'}],
    scenario: {
      eyebrow: 'Example',
      title: 'A check fails while you do something else',
      description: 'The agent wakes up, corrects the error, and waits again.',
      steps: [
        {
          kind: 'user',
          actor: 'You',
          text: '/watch-pr Watch pull request 128. Fix failed checks, and work on the review comments. Do not merge.',
        },
        {kind: 'assistant', actor: 'Agent', text: 'The watch is on. I stop here until something happens.'},
        {
          kind: 'result',
          actor: 'GitHub event',
          text: 'The check “tests” failed on pull request 128.',
          evidence: ['pull request 128', 'src/refunds.js'],
        },
        {
          kind: 'assistant',
          actor: 'Agent',
          text: 'The test for the full amount failed, because my change rounds the amount too early. I corrected it, ran the tests, and pushed the change.',
        },
        {
          kind: 'result',
          actor: 'GitHub event',
          text: 'All checks pass. One review comment asks for a better name.',
        },
        {
          kind: 'assistant',
          actor: 'Agent',
          text: 'I changed the name and answered the comment. The pull request is ready. Do you want to merge it?',
        },
      ],
    },
  },
];
