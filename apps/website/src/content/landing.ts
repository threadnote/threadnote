export const installCommand =
  'curl -fsSL https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.sh | sh';

export const noteStudyArticleSlug = 'does-a-note-change-what-the-agent-does';
export const noteStudyRecordUrl =
  'https://github.com/threadnote/threadnote/blob/main/apps/threadnote/test/evaluation/candidates/edit-note-v1/README.md';

export const retrievalStudyUrl =
  'https://github.com/threadnote/threadnote/blob/main/apps/threadnote/test/evaluation/candidates/longmemeval-s-default-v5.4.4/README.md';

/** Followed tasks of the edit note study v1. Source: apps/threadnote/test/evaluation/candidates/edit-note-v1. */
export const noteStudyTaskCount = 20;
export const noteStudyResults: ReadonlyArray<{label: string; followed: number; isThreadnote?: boolean}> = [
  {label: 'No note', followed: 9},
  {label: 'Rule in AGENTS.md', followed: 19},
  {label: 'Threadnote note', followed: 19, isThreadnote: true},
];

export const teamSteps: ReadonlyArray<{title: string; body: string; linkLabel: string; docsArticleId: string}> = [
  {
    title: 'One person',
    body: 'Your notes are text files on your computer. They are private. There is no server and no account.',
    linkLabel: 'Install Threadnote',
    docsArticleId: 'installation',
  },
  {
    title: 'A team',
    body: 'You share selected notes through a Git repository that your team owns. First, Threadnote checks each note for known kinds of passwords and keys. Your other notes stay private.',
    linkLabel: 'Share with a team',
    docsArticleId: 'share-with-git',
  },
  {
    title: 'An organization',
    body: 'You run a team memory server. Agents in the cloud can then search the notes without an installation. You can connect your own sign-in system, so each person has their own rights. You can also let agents propose notes, which a person approves in Git.',
    linkLabel: 'Run a team memory server',
    docsArticleId: 'team-memory-server',
  },
];

export const uses: ReadonlyArray<{title: string; body: string}> = [
  {
    title: 'Continue without explaining again',
    body: 'Your agent saves the state of a task when it ends. A new session starts with it: what is done, what was tested and what is left.',
  },
  {
    title: 'Change agents in the middle of a task',
    body: 'All agents that you connect use the same notes. Start in Claude Code, and continue in Codex or Grok Build.',
  },
  {
    title: 'Give each agent the decisions of your team',
    body: 'Share a decision once. The agents of your teammates see it when they work on the same project.',
  },
  {
    title: 'Do not repeat a failed attempt',
    body: 'Your agent can save why a change was rejected or taken back. When an agent works on that file again, it sees the failed attempt. At an edit, it can also see recent reverts from Git.',
  },
  {
    title: 'Take a feature from idea to pull request',
    body: 'Optional workflows guide the agent through a specification, a plan, the work and two reviews. Each step is saved, and you can give an approved plan to a teammate.',
  },
  {
    title: 'Use what you already wrote elsewhere',
    body: 'Connect GitHub, Linear, Obsidian, Pocket or Superhuman Docs. Your agents can then find the issue or document behind a decision.',
  },
];

export const workflowInstallCommand = 'threadnote mcp-install claude --dev-skills --apply';
export const workflowSteps: ReadonlyArray<{name: string; title: string; body: string; memory: string}> = [
  {
    name: 'dev-spec',
    title: 'Describe the feature',
    body: 'The agent writes a specification: what the feature must do, and how to check it. You approve it.',
    memory: 'The specification can link to your earlier decisions. It is saved with its reasons.',
  },
  {
    name: 'dev-plan',
    title: 'Plan the work',
    body: 'The agent reads the specification and your code, and divides the work into phases that can be tested. You approve the plan.',
    memory:
      'The plan stays linked to the specification. It also keeps the other options that the agent considered, and the reason for the choice.',
  },
  {
    name: 'dev-cycle',
    title: 'Build and review',
    body: 'One agent builds a phase. At least two other agents review it: one looks for errors, one looks for a simpler way.',
    memory:
      'The reviewers look for earlier failed attempts on the same files. Reviews and test results are saved, so a new session continues at the right phase. When the work is complete, Threadnote saves what was built and why.',
  },
  {
    name: 'watch-pr',
    title: 'Finish the pull request',
    body: 'The agent watches the pull request on GitHub, and works on failed checks and review comments. It does not merge without your permission.',
    memory: 'Threadnote saves each event and what the agent did about it.',
  },
];

export const planSharingSteps: ReadonlyArray<{title: string; body: string}> = [
  {
    title: 'Ana shares',
    body: 'The plan is reviewed and Ana approved it. Ana tells the agent: “Share this plan with the team.” Threadnote checks it for known kinds of passwords and keys. Then it puts a copy of the plan, the specification and the linked decisions in the team’s Git repository for shared notes.',
  },
  {
    title: 'Ben gets a reference',
    body: 'Ana’s agent returns a reference: a line of text that names this plan. Ana sends it to Ben.',
  },
  {
    title: 'Ben starts',
    body: 'Ben tells the agent: “Get the newest team notes, and start the work from this plan”, and adds the reference. Ben reviews and approves the plan. Threadnote also compares it with Ben’s code, and tells Ben if the code is different.',
  },
];

export const comparisonRows: ReadonlyArray<{
  name: string;
  writes: string;
  uses: string;
  change: string;
  isThreadnote?: boolean;
}> = [
  {
    name: 'Rules file: AGENTS.md or CLAUDE.md',
    writes: 'You',
    uses: 'Each agent that reads the file, for the whole team',
    change: 'No automatic warning',
  },
  {
    name: 'Built-in memory of Claude Code or Codex',
    writes: 'The agent. In Codex, you must turn it on',
    uses: 'That product, on your computer',
    change: 'The documentation describes no check',
  },
  {
    name: 'GitHub Copilot Memory',
    writes: 'Copilot, or you ask it to',
    uses: 'Copilot on paid plans, for people with access to the repository',
    change: 'Copilot checks the linked code. Facts expire after a time',
  },
  {
    name: 'Threadnote',
    writes: 'Your agents, or you',
    uses: 'All agents that you connect, and your team for the notes that you share',
    change: 'The agent sees a warning',
    isThreadnote: true,
  },
];

export const questions: ReadonlyArray<{
  question: string;
  answer: string;
  command?: string;
  id?: string;
}> = [
  {
    question: 'Does Threadnote send my code or notes anywhere?',
    answer:
      'Not to us. The notes and the search are on your computer, and usage statistics are off. But your agent reads the notes, so they also go to the company that runs its model, like your code does. Other people get a note only when you share it.',
  },
  {
    id: 'download',
    question: 'What does it download?',
    answer:
      'The program is a download of about 185 MB and needs about 440 MB on the disk. If your computer has 8 GB of memory or more, Threadnote also downloads a language model of 4.6 GB in the background. The model helps to find the right notes, but Threadnote works without it. Threadnote also installs its own updates. The first command below stops the model, the second stops the updates.',
    command: 'threadnote models setup --auto off\nthreadnote update --auto off',
  },
  {
    question: 'What if a note is wrong or old?',
    answer:
      'Tell your agent to replace the note. You can also delete it in the Manager, the local web page for your notes. Threadnote tells agents that a note is stored evidence, not an instruction, and that the code counts more. An agent can still follow a wrong note, so keep notes few and current.',
  },
  {
    question: 'What does it change on my computer?',
    answer:
      'Setup adds Threadnote to the settings and the instructions of your agent. Run it without --apply to see each change first. Updates keep these additions current.',
  },
  {
    question: 'Do I have to tell my agent to save things?',
    answer:
      'Usually not. Threadnote tells your agent to save the state of each task. It can also save a decision or the reason for a failed attempt. If something is important, say “remember this”, and check that the agent confirms it. Threadnote also keeps a local record of test runs for 7 days, and of used notes for 180 days.',
  },
  {
    question: 'How do I remove it?',
    answer:
      'This command removes the threadnote command and its connections to your agents. Your notes, the language model and the program folder stay. To delete the notes and the model too, add --erase-memories. On macOS and Linux, the program folder is ~/.local/share/threadnote.',
    command: 'threadnote uninstall',
  },
];
