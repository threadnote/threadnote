import {Array as EffectArray} from 'effect';
import {useEffect} from 'react';
import {InlineText} from '../components/InlineText';
import {SiteShell} from '../components/SiteShell';
import {docsArticleHref, setDocumentMeta, siteHref} from '../lib/site';

interface Question {
  readonly question: string;
  /** Paragraphs with inline Markdown. */
  readonly answer: readonly string[];
}

const groups: ReadonlyArray<{id: string; title: string; questions: readonly Question[]}> = [
  {
    id: 'notes',
    title: 'Notes',
    questions: [
      {
        question: 'What is a note?',
        answer: [
          'A note is a small text file. It has one decision with its reason, or the state of a task. It can link to the files that it is about. The commands and tools of Threadnote call it a “memory”.',
          'A **handoff** is a note for the next session: what is done, what was tested and what is left. Your agent usually saves one at the end of a task. Read more about [notes and handoffs](/docs/notes/).',
        ],
      },
      {
        question: 'Does it replace AGENTS.md or the documentation in my repository?',
        answer: [
          'No. Keep rules that apply to all work in `AGENTS.md` or `CLAUDE.md`, and keep your design documents in the repository. The code and these files count more than a note.',
          'Threadnote is for what does not fit there: the state of each task, and many decisions about single files.',
        ],
      },
      {
        question: 'Can a wrong note mislead my agent?',
        answer: [
          'Yes. Threadnote tells the agent that a note is stored evidence and not an instruction, and that the code counts more. An agent can still follow a wrong note.',
          'So keep notes few and current. Tell your agent to replace a wrong note, or delete it in the [Manager](/docs/manager/). See also [how to find old notes](/docs/keep-notes-current/).',
        ],
      },
      {
        question: 'Why does a note say that the file changed?',
        answer: [
          'The note has a link to a file or a function, and that code is different now. This does not mean that the note is wrong. It means that somebody must check it.',
          'Ask your agent to compare the note with the code. If the note is still true, the agent saves it again with a new link, and the warning goes away. To get fewer warnings, [link the note to one function](/docs/link-notes-to-files/).',
        ],
      },
    ],
  },
  {
    id: 'data',
    title: 'Your data',
    questions: [
      {
        question: 'Where are my notes? Is Threadnote a cloud service?',
        answer: [
          'Your notes are on your computer, in the folder `~/.threadnote`. There is no Threadnote cloud and no account. You can also [use your notes on two computers](/docs/notes/#use-your-notes-on-two-computers).',
          'A team can share selected notes through its own Git repository. A team can also run its own [team memory server](/docs/team-memory-server/), for example for agents in the cloud.',
        ],
      },
      {
        question: 'Does Threadnote send my notes to an AI provider?',
        answer: [
          'By default, Threadnote does not. The search and the language model run on your computer, and usage statistics are off until you turn them on. If you select a remote model for drafts, it gets the notes for that draft.',
          'But your agent reads the notes, so they also go to the company that runs its model, like your code does. Threadnote uses the network to download its model and its updates, and to synchronize the sources and the team notes that you connect. See [privacy and network use](/docs/privacy/).',
        ],
      },
      {
        question: 'Does my team see every note?',
        answer: [
          'No. Each note is private until you share it. Threadnote then checks it for known kinds of passwords and keys, and you can read the exact text in a preview. The check does not find each secret.',
          'Handoffs and personal preferences are never shared through Git. See [how to share notes](/docs/share-with-git/).',
        ],
      },
      {
        question: 'Can I use it at work?',
        answer: [
          'Threadnote is free software with the license [AGPL-3.0-or-later](https://github.com/threadnote/threadnote/blob/main/LICENSE). The license has conditions for copies and changed versions that you give to others, and for changed versions that others use over a network. We cannot give legal advice, so ask the people in your company who decide about licenses.',
          'For the installation and updates, it needs `github.com`, `api.github.com`, `raw.githubusercontent.com` and `release-assets.githubusercontent.com`, where GitHub stores the downloads. The large language model comes from `huggingface.co`, and you can [turn this download off](/docs/local-models/#stop-the-large-model). It also needs the Git server of your team notes and each source that you connect. See [privacy and network use](/docs/privacy/).',
        ],
      },
      {
        question: 'Can I use Obsidian without giving it all my notes?',
        answer: [
          'Yes. You choose which folders of your vault Threadnote can read, and which notes Threadnote copies to Obsidian. These copies go in one direction: a change in Obsidian does not change the note. See [other sources](/docs/other-sources/).',
        ],
      },
    ],
  },
  {
    id: 'agents',
    title: 'Agents and search',
    questions: [
      {
        question: 'Claude Code already has a memory. Do I need both?',
        answer: [
          'You can use both. Threadnote does not read or change the memory of Claude Code. If only you use Claude Code, on one computer, its own memory can be enough.',
          'Threadnote is for notes that your other agents and your team also use, and it warns when the linked code changed. If the same fact is in both, correct it in both.',
        ],
      },
      {
        question: 'Which agents can use it?',
        answer: [
          'Agents that can use local MCP tools. MCP is the connection through which an agent calls other programs. The [list of supported agents](/agents/) says which ones Threadnote sets up for you, and which ones you set up yourself.',
          'Claude Code, Codex and the Grok Build (Cursor) app also get a note at the file that they work on. All other agents search the notes.',
        ],
      },
      {
        question: 'How does my agent get the note about a file?',
        answer: [
          'Threadnote adds a hook, a small program that the agent runs each time it works on a file. The hook shows the notes with a link to this file, and it limits how much text it adds. The same text normally comes once in a session, in Claude Code again after the conversation is compacted. See [notes in your agent](/docs/notes-in-your-agent/).',
        ],
      },
      {
        question: 'What happens if the local language model is not there?',
        answer: [
          'Search still works. The large model (4.6 GB) checks unclear search results, adds search words to notes, and compares suggested notes with the notes that you have. Without it, you do not get this help.',
          'The small search model is part of the program. It finds notes with a similar meaning. If it is missing, use the exact word: a search for “refund” does not find “refunds”. See [local models](/docs/local-models/).',
        ],
      },
    ],
  },
  {
    id: 'versions',
    title: 'Threadnote 6',
    questions: [
      {
        question: 'Do my notes stay when I update to Threadnote 6?',
        answer: [
          'Yes. Threadnote 6 reads the notes of version 5 as they are. Your team repositories and your connected agents stay too. Do not delete `~/.threadnote`. Read the [upgrade guide](/docs/upgrade/) first if you use version 3 or 4.',
        ],
      },
      {
        question: 'Is the code graph gone?',
        answer: [
          'No, but it is off, and we do not develop it at this time. The notes do not need it. If you used it in version 5, your index is still there, and you can turn it on again. See [code graph](/docs/code-graph/).',
        ],
      },
    ],
  },
];

export default function FaqPage() {
  useEffect(() => {
    setDocumentMeta(
      'Questions and answers',
      'Answers about Threadnote: what a note is, where your notes are, what your team can see, which agents work, and what changed in version 6.',
    );
  }, []);

  return (
    <SiteShell page="faq" fullBleed>
      <div className="home">
        <section className="home-hero">
          <div>
            <h1>Questions and answers</h1>
            <p className="home-hero__lede">
              Short answers about notes, your data, agents and Threadnote 6. The{' '}
              <a href={siteHref('#questions')}>home page</a> answers what Threadnote downloads, what it changes and how
              you remove it.
            </p>
          </div>
          <nav aria-label="Questions by subject">
            {EffectArray.map(groups, group => (
              <p key={group.id}>
                <a href={`#${group.id}`}>{group.title}</a>
              </p>
            ))}
          </nav>
        </section>

        {EffectArray.map(groups, group => (
          <section className="home-section" id={group.id} key={group.id}>
            <h2>{group.title}</h2>
            <div className="home-questions">
              {EffectArray.map(group.questions, item => (
                <details key={item.question}>
                  <summary>{item.question}</summary>
                  {EffectArray.map(item.answer, paragraph => (
                    <p key={paragraph}>
                      <InlineText>{paragraph}</InlineText>
                    </p>
                  ))}
                </details>
              ))}
            </div>
          </section>
        ))}

        <section className="home-section">
          <h2>Your question is not here?</h2>
          <p>
            Search the docs, look at the <a href={siteHref('agents/')}>supported agents</a>, or ask in the{' '}
            <a href="https://github.com/threadnote/threadnote/issues">issues on GitHub</a>.
          </p>
          <div className="home-hero__actions">
            <a className="button" href={siteHref('docs/')}>
              Read the docs
            </a>
            <a className="button button--ghost" href={docsArticleHref('installation')}>
              Install Threadnote
            </a>
          </div>
        </section>
      </div>
    </SiteShell>
  );
}
