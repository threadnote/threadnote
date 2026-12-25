import {Array as EffectArray} from 'effect';
import {useEffect} from 'react';
import articles from 'virtual:threadnote-articles';
import {CodeBlock} from '../components/CodeBlock';
import {SiteShell} from '../components/SiteShell';
import {
  comparisonRows,
  installCommand,
  noteStudyArticleSlug,
  noteStudyRecordUrl,
  noteStudyResults,
  noteStudyTaskCount,
  questions,
  retrievalStudyUrl,
  teamSteps,
  uses,
  workflowInstallCommand,
  planSharingSteps,
  workflowSteps,
} from '../content/landing';
import {docsArticleHref, githubUrl, setDocumentMeta, siteHref, whatsNewArticleHref} from '../lib/site';

function UsesSection() {
  return (
    <section className="home-section home-section--wide" id="uses">
      <h2>What you can do with it</h2>
      <ul className="home-uses">
        {EffectArray.map(uses, use => (
          <li key={use.title}>
            <h3>{use.title}</h3>
            <p>{use.body}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ExampleSection() {
  return (
    <section className="home-section" id="example">
      <h2>Example: nobody says “save this”</h2>
      <ol className="home-steps">
        <li>
          <h3>You ask for a change</h3>
          <blockquote>Some payments still fail after the last retry. Make sendPayment more reliable.</blockquote>
          <p>The agent changes the code and runs the tests. You close the session.</p>
        </li>
        <li>
          <h3>The agent saves the state by itself</h3>
          <div className="home-delivery__note">
            <p>
              Done in working tree, uncommitted: 1s then 2s backoff between attempts. Verification: npm test, 5 pass.
              Risk: cause of the remaining failures is unconfirmed. Next step: check failure reasons.
            </p>
          </div>
        </li>
        <li>
          <h3>A new session continues</h3>
          <blockquote>What did we do last on payments, and what is left to do?</blockquote>
          <p>
            The new agent answers: the waits are done but not committed, all 5 tests pass, and nobody knows yet why some
            payments fail. It starts from there, and you explain nothing again.
          </p>
        </li>
      </ol>
      <p className="home-small">
        We ran this example and the example of Ana and Ben with Claude Code on 24 December 2026, three times each, in a
        small test project. The result was the same each time. The texts are shortened. We wrote Ana’s note ourselves.
      </p>
    </section>
  );
}

function AutomaticSection() {
  return (
    <section className="home-section home-section--wide" id="how-it-works">
      <h2>How it works</h2>
      <div className="home-section__text">
        <p>
          A note is a text file on your computer. It has a decision or the state of a task, and links to the files that
          it is about. Threadnote connects to your agents, so they can save, find and read these notes.
        </p>
      </div>
      <div className="home-split">
        <div>
          <h3>This happens by itself</h3>
          <ul>
            <li>At the end of a task, the agent saves what is done, tested and left.</li>
            <li>
              At the start of a session, Claude Code sees a few note titles. The newest handoff of your branch comes
              first.
            </li>
            <li>When the agent works on a file, it gets the note about that file.</li>
            <li>If the file changed after the note was saved, the agent sees a warning.</li>
            <li>New notes of your team arrive in the background.</li>
          </ul>
        </div>
        <div>
          <h3>This is your decision</h3>
          <ul>
            <li>
              Which decisions to share with your team. All other notes stay private. An agent can update a note that you
              already shared.
            </li>
            <li>Which specification and plan are good enough to build.</li>
            <li>Which sources to connect, for example GitHub.</li>
            <li>What to correct or delete. You can read and edit each note.</li>
          </ul>
        </div>
      </div>
      <p className="home-small">
        Saving works through instructions that Threadnote gives to your agent. An agent usually follows them, but it can
        forget. The start of a session and the note at a file use hooks: small programs that your agent runs each time.
        Notes at a file work in Claude Code, Codex and the Grok Build app. The start of a session is different in each
        agent. On Windows, you turn the hooks on yourself. Other agents can search the notes.
      </p>
    </section>
  );
}

function WorkflowSection() {
  return (
    <section className="home-section" id="workflows">
      <h2>Workflows that remember</h2>
      <p>
        Many skills can write a specification or a plan. But what happens to it when the session ends, when a colleague
        takes over, or when somebody asks half a year later why it was built this way?
      </p>
      <p>
        Threadnote keeps the specification, the plan, the reviews and the reasons, so the next session or a teammate can
        use them. It does this in four optional workflows. They are skills that you start in your agent. A small fix
        does not need them.
      </p>
      <ol className="home-steps">
        {EffectArray.map(workflowSteps, step => (
          <li key={step.name}>
            <h3>
              {step.title} <code>{step.name}</code>
            </h3>
            <p>{step.body}</p>
            <p className="home-memory">
              <strong>Memory:</strong> {step.memory}
            </p>
          </li>
        ))}
      </ol>
      <h3 id="share-a-plan">Give a plan to a teammate</h3>
      <p>One person can plan a feature, and another person can build it, with a different agent if they like.</p>
      <ol className="home-plain-steps">
        {EffectArray.map(planSharingSteps, step => (
          <li key={step.title}>
            <strong>{step.title}.</strong> {step.body}
          </li>
        ))}
      </ol>
      <p className="home-small">
        Specifications and plans are private until you share them. Both people need the workflows installed, and the
        same repository for shared notes. A specification is shared together with its approved plan, not alone. Reviews
        and test results stay private. After the start, each person has their own copy, and Threadnote does not
        synchronize the progress.
      </p>
      <CodeBlock label="Add the workflows" code={workflowInstallCommand} />
      <p>
        Do you already have a planning skill that you like? Keep it. The notes work without these workflows.{' '}
        <a href={docsArticleHref('development-workflows')}>Read about the workflows</a>.
      </p>
    </section>
  );
}

function StartSection() {
  return (
    <section className="home-section" id="start">
      <h2>Start in a few minutes</h2>
      <ol className="home-steps">
        <li>
          <h3>Install Threadnote</h3>
          <CodeBlock label="macOS and Linux" code={installCommand} />
          <p>
            On Windows, use the <a href={docsArticleHref('installation')}>PowerShell command</a>. You do not need an
            account. The download is about 185 MB. On a computer with 8 GB of memory or more, Threadnote also downloads
            a 4.6 GB language model in the background, for better search. <a href="#download">You can stop that</a>.
          </p>
        </li>
        <li>
          <h3>Connect your agent</h3>
          <CodeBlock
            label="In your repository"
            code={`threadnote setup claude          # shows the plan
threadnote setup claude --apply  # makes the changes`}
          />
          <p>
            For Codex, write <code>codex</code>. For Grok Build, write <code>cursor</code>, its old name. Then restart
            the agent. In Codex, open <code>/hooks</code> and approve Threadnote. Until then, Codex can search and save
            notes, but no note appears by itself.
          </p>
        </li>
        <li>
          <h3>Work as usual</h3>
          <p>Finish a task with your agent. Then open a new session and ask:</p>
          <blockquote>What did we do last, and what is left to do?</blockquote>
          <p>
            The new session answers from the notes. You can also save a decision yourself: “Remember that we never …”.
          </p>
        </li>
      </ol>
    </section>
  );
}

function EvidenceSection() {
  const studyIsPublished = EffectArray.some(articles, article => article.slug === noteStudyArticleSlug);
  return (
    <section className="home-section" id="evidence">
      <h2>What we measured</h2>
      <h3>Continuing a task took much less work</h3>
      <p>
        One session started to fix a bug, and stopped. Then a new session had to finish it. We did this for five bugs in
        open-source projects, with and without Threadnote.
      </p>
      <dl className="home-numbers">
        <div>
          <dt>fewer tokens for each finished task</dt>
          <dd>65.6%</dd>
        </div>
        <div>
          <dt>less time for each finished task</dt>
          <dd>46.1%</dd>
        </div>
        <div>
          <dt>tasks finished correctly, against 4 of 5 without it</dt>
          <dd>5 of 5</dd>
        </div>
      </dl>
      <p>
        The numbers count both sessions. This was our own study with one model and Threadnote 5.1 beta. Without
        Threadnote, the new session got the files, but no summary. With Threadnote, it got the saved summary, and also
        one result from the code graph. In Threadnote 6 the code graph is optional and off. We have not measured the
        summary alone.
      </p>
      <p>
        <a className="home-link" href={whatsNewArticleHref('graphmem-agent-continuation-study')}>
          Read the study of continued tasks
        </a>
      </p>
      <h3>Agents follow a decision that they know</h3>
      <p>
        We gave an agent {noteStudyTaskCount} tasks from our own repository. For each task there was a team decision
        that the request did not mention. Hidden tests checked if the code followed it.
      </p>
      <dl className="home-chart">
        {EffectArray.map(noteStudyResults, result => (
          <div key={result.label} className={result.isThreadnote ? 'home-chart__row--threadnote' : undefined}>
            <dt>{result.label}</dt>
            <dd>
              <span
                className="home-chart__bar"
                style={{width: `${(result.followed / noteStudyTaskCount) * 100}%`}}
                aria-hidden="true"
              />
              <span className="home-chart__value">
                {result.followed} of {noteStudyTaskCount}
              </span>
            </dd>
          </div>
        ))}
      </dl>
      <p>
        A plain rule in <code>AGENTS.md</code> gave the same result. So the text of a decision helps, wherever it is.
        Your agent can save it for you, and Threadnote shows it at the file that it is about. This was one run for each
        task with one model, and we chose 14 of the 20 tasks because we expected an agent to miss the decision.
      </p>
      <p>
        <a
          className="home-link"
          href={studyIsPublished ? whatsNewArticleHref(noteStudyArticleSlug) : noteStudyRecordUrl}
        >
          Read the study of decisions
        </a>
      </p>
      <h3>Threadnote finds the right note</h3>
      <p>
        In a public test with 470 questions about old conversations, Threadnote 5.4 put everything that was needed in
        its first five results for 84.5% of the questions, and in its first ten for 89.4%.{' '}
        <a href={retrievalStudyUrl}>See the test and its limits</a>.
      </p>
      <h3>What independent studies say</h3>
      <p>
        Memory can help an agent, but it can also mislead it.{' '}
        <a href="https://arxiv.org/abs/2610.27524">One benchmark</a> found both. In{' '}
        <a href="https://arxiv.org/abs/2610.30571">another study</a>, a controlled test, two agents followed an
        out-of-date instruction file in 90% of their choices. So Threadnote warns when the code behind a note changed.
        These studies did not test Threadnote.
      </p>
      <h3>We use it ourselves</h3>
      <p>
        We build Threadnote with Threadnote. The agents that work on it read and save notes as they work. The first
        public release was in May 2026. The code, the tests and <a href={`${githubUrl}/releases`}>every release</a> are
        on GitHub.
      </p>
    </section>
  );
}

function TeamSection() {
  return (
    <section className="home-section" id="teams">
      <h2>From one person to a whole organization</h2>
      <p>Start alone. Add the next step only when you need it. Your notes stay in the same format.</p>
      <ol className="home-steps">
        {EffectArray.map(teamSteps, step => (
          <li key={step.title}>
            <h3>{step.title}</h3>
            <p>{step.body}</p>
            <a className="home-link" href={docsArticleHref(step.docsArticleId)}>
              {step.linkLabel}
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
}

function CompareSection() {
  return (
    <section className="home-section home-section--wide" id="compare">
      <h2>How it differs</h2>
      <div className="home-section__text">
        <p>
          <strong>For a few rules that apply to all work, a plain file is enough.</strong> Write them in{' '}
          <code>AGENTS.md</code> or <code>CLAUDE.md</code>, and keep that file when you use Threadnote. Threadnote adds
          what does not fit in one file: the state of each task, many decisions about single files, and a warning when
          the code changes.
        </p>
      </div>
      <table className="home-table">
        <thead>
          <tr>
            <th scope="col">Where the knowledge is</th>
            <th scope="col">Who writes it</th>
            <th scope="col">Who can use it</th>
            <th scope="col">When the code changes</th>
          </tr>
        </thead>
        <tbody>
          {EffectArray.map(comparisonRows, row => (
            <tr key={row.name} className={row.isThreadnote ? 'home-table__row--threadnote' : undefined}>
              <th scope="row">{row.name}</th>
              <td data-label="Who writes it">{row.writes}</td>
              <td data-label="Who can use it">{row.uses}</td>
              <td data-label="When the code changes">{row.change}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export default function LandingPage() {
  useEffect(() => {
    setDocumentMeta(
      'Shared memory for coding agents',
      'Your coding agents save what they did, what they decided and what is left to do. The next session or another agent continues from there. Your team gets the decisions that you share.',
    );
  }, []);

  return (
    <SiteShell page="home" fullBleed>
      <div className="home">
        <section className="home-hero">
          <div>
            <h1>Shared memory for your coding agents and your team</h1>
            <p className="home-hero__lede">
              Your agents save what they did, what they decided and what is left to do. The next session or another
              agent continues from there. Your team gets the decisions that you share. You work as usual.
            </p>
            <div className="home-hero__actions">
              <a className="button" href="#start">
                Get started
              </a>
              <a className="button button--ghost" href="#uses">
                What you can do with it
              </a>
            </div>
            <p className="home-small">
              Free and open source. Works with Claude Code, Codex, Grok Build (Cursor) and more. Runs on your computer,
              without an account. <a href="#evidence">Tested in published studies</a>.
            </p>
          </div>
          <figure className="home-delivery">
            <figcaption>Ana’s agent saves a decision. Ana shares it.</figcaption>
            <div className="home-delivery__note">
              <p>
                Refunds must not use sendPayment. Reason: the provider books such a refund as a new charge, and finance
                corrects it by hand. Use the refund endpoint of the provider.
              </p>
            </div>
            <figcaption>Later, Ben asks for something new</figcaption>
            <blockquote>Add a refundPayment function. It takes the payment to refund.</blockquote>
            <figcaption>Ben’s agent already knows</figcaption>
            <div className="home-delivery__note">
              <p>
                It doesn’t use sendPayment, because a shared team note says the provider books a refund sent that way as
                a new charge.
              </p>
            </div>
          </figure>
        </section>

        <UsesSection />
        <ExampleSection />
        <AutomaticSection />
        <StartSection />
        <WorkflowSection />
        <TeamSection />
        <EvidenceSection />
        <CompareSection />

        <section className="home-section" id="questions">
          <h2>Questions</h2>
          <div className="home-questions">
            {EffectArray.map(questions, item => (
              <details key={item.question} id={item.id}>
                <summary>{item.question}</summary>
                <p>{item.answer}</p>
                {item.command ? <CodeBlock code={item.command} /> : null}
              </details>
            ))}
          </div>
          <div className="home-hero__actions">
            <a className="button" href="#start">
              Get started
            </a>
            <a className="button button--ghost" href={siteHref('docs/')}>
              Read the docs
            </a>
            <a className="button button--ghost" href={siteHref('pro-tips/')}>
              Pro tips
            </a>
            <a className="button button--ghost" href={githubUrl}>
              Source on GitHub
            </a>
          </div>
        </section>
      </div>
    </SiteShell>
  );
}
