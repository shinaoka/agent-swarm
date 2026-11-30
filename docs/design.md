# Agent swarm v2: one superagent, advisors, workers

Status: design (2026-11-29). Phase 1 of the superagent is built (PR #1); the
trial runs on the Koushi project, where its current superagent is
implementing the rest. It replaces the v1 design in
[archive/v1/](archive/v1/design.md). Working names (`agentd`, `superagent`,
the dispatcher) are placeholders.

## Why a second design

v1 tried to protect everything at once: one container per agent, host brokers,
credential proxies, a merge broker, a chief per project above the
superagents, an owner chief above the chiefs, a management machine and 25
Matrix rooms. Every piece was reasonable on its own; together they were too
much to build, run and debug.

v2 starts from what already runs every day (an orchestrator with a long-lived
agent, scheduled patrols and workers in terminal panes reached over SSH) and
replaces only the parts that keep breaking:

- **The terminal multiplexer.** The current one is built for people: panes,
  layouts, a UI. Panes disappear and state gets lost. Agents need none of the
  human features.
- **The long-lived agent.** It runs one conversation. When it starts working
  on something itself, it stays busy for ten minutes, answers nothing, and
  the scheduled jobs wait behind it.
- **Memory mixed into one repository** with the mechanisms, the
  project facts and the agent's notes all side by side.

## The decisions

| | v2 |
| --- | --- |
| People | One: the owner. Nobody else can instruct an agent. |
| Agents that plan | One **superagent**. No chief, no owner chief. It is the only agent that can start other agents. |
| Agents that know | **Advisors**: several per project are allowed, each with its own long-term memory of a repository or an area. They only answer questions. |
| Agents that work | **Workers**: ordinary CLI agents (Claude Code, Codex, pi, ...) started on a machine by a small daemon. |
| Isolation | None beyond today's: no containers. The trust model is the current one (see [Security](#security)). |
| Talking | Matrix through Koushi, for the owner, the superagent and the workers. |
| Starting agents | The superagent asks the **dispatcher**, a program (not a model) that checks the rules and holds the only keys to `agentd` on each machine. |
| Data | Three places: the framework (public), the project configuration (private git), the memory (local git). |
| Judgment | The superagent does not review. Reviews and other judgment go to a **subagent** (a child run in the harness) or a worker, as the project's rules say. |
| Tasks | A structured ledger kept by the program; the model plans and explains, the program checks completion and stalls. |
| First project | Koushi. sparse-ir, tensor4all and the others move only after Koushi runs well. |

## How it fits together

```mermaid
flowchart LR
  you([owner]) -- Matrix --> sa
  subgraph mac["superagent machine (MacBook Pro)"]
    sa[superagent harness]
    adv[advisors: same harness, read-only tools]
    disp[dispatcher]
    k1[Koushi]
    svc[launchd / systemd]
    mem[(memories, local git)]
    cfg[(project config)]
    sa --- k1
    adv --- k1
    svc -- keeps alive --> sa & disp
    sa -- "spawn requests (local socket)" --> disp
    sa --- mem
    adv --- mem
    cfg --> sa
  end
  subgraph host["worker machine (the same Mac in phase 2)"]
    agentd[agentd]
    w1[worker: claude]
    w2[worker: codex]
    k2[Koushi]
    agentd --> w1 & w2
    w1 & w2 --- k2
  end
  disp -- "SSH: spawn / list / tail / kill" --> agentd
  k1 <-- "Matrix: briefs and reports" --> k2
```

- You talk to the superagent in one Matrix room.
- The superagent asks the dispatcher for a worker; the dispatcher checks the
  rules and starts it with `agentd` over SSH. The superagent then briefs it in
  Matrix. The worker answers in Matrix on its own account.
- Workers and the superagent ask **advisors** in Matrix about a repository's
  conventions and history. Advisors answer and do nothing else.
- `agentd` is used for the life cycle (start, stop, status) and for looking at
  a worker's screen when it is stuck. Conversation goes through Matrix.

## Three kinds of data

| | Framework | Project configuration | Memory |
| --- | --- | --- | --- |
| Holds | harness, `agentd`, gate scripts that are generic, file formats, prompts | the project's purpose, repositories, rooms, rules (including the owner's decision profile), schedules, machines | handoff, instructions, decisions, the worklog, run transcripts |
| Written by | developers | **the owner** (agents only propose) | **the superagent**; each advisor its own |
| Changes | per release | now and then | every run |
| Where | public repository, open source | private git repository, one per project to start | local git repository on the superagent machine, no remote, plus encrypted backup |

The superagent is started with the paths of a configuration directory and a
memory directory. Nothing else tells it which project it serves. Each advisor
is started the same way, with the same configuration and a memory directory
of its own (see [Advisors](#advisors)).

Three boundary rules keep the layers from mixing again:

1. The framework contains no project data.
2. The configuration contains nothing an agent wrote. An agent writes a
   proposed rule change into its memory; the owner copies it into the
   configuration.
3. The memory contains no rules.

### Project configuration

```text
koushi-swarm/                    private git repository
  project.toml                   name, purpose, repositories, Matrix rooms,
                                 allow-list (the owner), models
  rules/                         persona, numbered rules, facts, knowledge,
                                 precedents, the owner's decision profile
  schedules/<job>.toml           one file per scheduled job
  gates/                         project-specific gate scripts, if any
  workers.toml                   worker kinds: command, working directory,
                                 Koushi profile
  subagents/<role>.toml          subagent roles: prompt, model, tools, budget
  advisors/<name>.toml           advisors: area, repositories, model
  dispatch.toml                  who may start what, limits (read by the dispatcher)
  machines.toml                  where workers may run (phase 3)
```

`project.toml` may carry an optional `[models.custom]` block (provider, model, api, base_url,
api_key_env, context_window, max_tokens, reasoning, input, cost) for a model pi-ai's registry does
not know. A spec equal to `provider/model` of that block is built from it (a known provider may be
overridden this way); every other spec still goes to pi-ai. The API must be a registered pi-ai
transport and the key comes from the named environment variable; pi's `models.json` is not read.

The superagent reads `rules/` pinned by its git tree hash, and records that
hash with every decision, so it is always known which rules a decision was made
under.

### Memory

```text
koushi-memory/                   local git repository, no remote
  MEMORY.md                      durable facts and decisions; small; read by every run
  handoff.md                     the current picture; read by every run
  instructions.jsonl             every owner instruction, verbatim, with time
                                 and Matrix event id, and its status
  tasks/events.jsonl             the task ledger: plans and steps, as events
  tasks/state.sqlite             current task state; not in git; rebuilt from events
  ledger/decisions/*.jsonl       consequential decisions with the rule ids used
  ledger/verdicts/*.jsonl        rejections confirmed by the owner
  proposals/<date>-<name>.md     proposed rule, gate or schedule changes, for the owner
  log/<date>/<run-id>.md         one file per run: what it did and why
  gates/<job>/<time>.out         a gate's output, saved only when it changed
  runs/<run-id>.jsonl            the full transcript of a run; not read normally
  threads/<thread-id>.md         summary of a long thread, written at handover
  index.sqlite                   full-text index; not in git; rebuilt from files
```

- **Kept forever.** Nothing is deleted or edited after it is written. The
  week's important facts move into `MEMORY.md` and a monthly summary; the raw
  files stay.
- **One file per run.** Runs in different threads work at the same time, so
  they never append to a shared file. Only `handoff.md` and `MEMORY.md` are
  rewritten, under a lock.
- **Search instead of reading everything.** Each run reads only the small
  files. Older material is found with `memory_search`, backed by SQLite
  full-text search (with a tokenizer that handles Japanese). Vector search
  only if full-text proves too weak.
- **git for review.** The owner can read with `git log` what the agent
  remembered, and revert it.

This follows what other agent frameworks converged on: curated Markdown read
at start (OpenClaw `MEMORY.md`, Hermes `MEMORY.md`), dated append-only logs
(OpenClaw `memory/YYYY-MM-DD.md`), structured records in JSONL (Beads), and a
full-text index for older material (Hermes `session_search`).

## The superagent

### What it does and does not do

The superagent plans, delegates, follows up and reports. It does not do the
work itself. Its tools are fixed:

| Tool | For |
| --- | --- |
| `matrix_read`, `matrix_send` | the owner's room and the workers' threads; `matrix_send` always states whom it mentions |
| `worker_spawn`, `worker_list`, `worker_tail`, `worker_send`, `worker_kill` | the dispatcher, which runs `agentd` |
| `gh` (metadata only: state, checks, reviews, labels; comments and labels) | GitHub; no diffs or file contents |
| `subagent_start` | hand a review or other judgment to a subagent role; the result arrives later as an event |
| `task_plan`, `task_add`, `task_update`, `task_query` | the task ledger; the program checks every change |
| `memory_read`, `memory_write`, `memory_search` | its memory directory |
| `scratch_read`, `scratch_write` | drafts in this run's scratch directory; nothing there can be run |
| `config_read` | the project configuration |

It has no shell and cannot edit code. Anything longer than a quick look goes
to a worker. This is what keeps it responsive: it cannot start ten minutes of
work, because it has no tool to do it with.

### Where files go

The superagent writes files, but never runs them. A one-off script, even a
short one, is a worker's job.

| What | Who | Where |
| --- | --- | --- |
| a script to write and run once (collect data, check something) | a worker | the worker's working directory |
| drafts: an issue text, a report, a plan | the superagent | `scratch/<run-id>/` |
| what must be kept | the superagent | memory: `log/`, `MEMORY.md`, ... |
| a new gate, rule or schedule | the superagent proposes, the owner adopts | memory `proposals/`, then the configuration |

- **Scratch** is `~/.local/state/agent-swarm/<project>/scratch/<run-id>/`,
  outside the memory, because the memory is never edited or deleted and
  drafts are. A run writes only in its own directory. Scratch directories are
  deleted 30 days after their run ends; a run copies whatever must stay into
  the memory before it ends.
- **A worker's working directory** comes from its kind in `workers.toml` (for
  example `~/work/koushi/<job>/`), or from `--cwd` when it is started.
- **A useful script becomes a gate by proposal.** A worker that wrote a
  script worth repeating says so in its report. The superagent writes a
  proposal into `proposals/`, and the owner copies it into `gates/` and
  `schedules/` in the configuration. The configuration never contains what an
  agent wrote directly.
- Starting a worker for a small script costs a few seconds. If that proves
  too slow, a long-lived utility worker on the superagent's machine can be
  reused; the superagent itself does not get a way to run code.

### What is resident, and what wakes

Two things are easy to confuse:

- **Resident:** the `superagent` program. One small process on the
  superagent machine, always running. It is not a model. It waits for events,
  keeps the table of active runs, runs the scheduled gates, and starts runs.
  While it waits it costs nothing.
- **Not resident:** the conversation with the model. "Waking the superagent"
  means that the program starts a **run** inside itself: it builds the
  context, calls the LLM API in a loop with the fixed tools, and ends. The
  model works only while it is being called.

Workers are different. A worker is a real CLI process (Claude Code, Codex,
pi) kept running by `agentd` in a terminal. A Matrix message reaches it
through Koushi's plugin for that harness (for Claude Code, Channels), which
types the message into the running session.

One request, end to end:

```mermaid
sequenceDiagram
  actor O as owner
  participant K as Koushi (superagent machine)
  participant S as superagent program
  participant L as LLM API
  participant D as dispatcher
  participant A as agentd (worker machine)
  participant W as worker (Claude Code, account w1)
  O->>K: "#sir: koushi CI on macOS is red, find out why"
  K->>S: wake row over the agent IPC
  S->>S: start a run for this thread; read memory and thread
  S->>L: context + tools
  L-->>S: call worker_spawn
  S->>D: spawn claude for job-17
  D->>D: check dispatch.toml; pick slot w1
  D->>A: ssh host agentd spawn claude --name job-17
  A->>W: start Claude Code in a terminal; it joins Matrix as w1
  L-->>S: call matrix_send (brief in #sir-work, mention w1; ack to owner)
  S->>K: send both messages
  K-->>O: "Started a worker on it"
  K->>W: brief, through the Channels plugin
  W->>W: investigates, opens a PR
  W->>K: report in the job thread, mentioning the superagent
  K->>S: wake row
  S->>L: run for the job thread: report + context
  S->>K: summary to the owner's thread
  K-->>O: cause and fix PR
```

A scheduled job takes the same path from step 3 on: the `superagent`
program's own scheduler runs the gate every ten minutes, and only when its
output changed does it start a run in the job's lane.

### Runs, not a long-lived session

There is no process that holds a conversation for weeks. Something happens
(a message, a timer, a worker's report), and a **run** starts, does its part
and ends. The conversation itself lives in Matrix; the superagent's continuity
lives in its memory.

What wakes a run, and which **lane** it runs in:

| Event | Lane | Concurrency |
| --- | --- | --- |
| a message in the owner's room | the message's thread | one run per thread; threads run in parallel |
| a worker's message | the job's thread | same |
| a scheduled job fired | that job | one run per job; if the last run is still going, this one is skipped |
| a step became ready, or the stall check reported | the plan's thread | one run per thread, as above |

The rules for a thread:

1. **One run per thread at a time.** That run owns the thread.
2. **New messages reach the running run.** Between steps (after each model
   response, after each tool call) the run takes new messages in its thread
   into its context. The owner can keep writing; the same run answers.
3. **A run ends when everything is answered and nothing has arrived for an
   hour.** While it waits it costs nothing: it is blocked on Koushi, not on the
   model.
4. **A run hands over when its context is large** (for example half the
   model's window): it answers what it has, writes a summary to
   `threads/<thread-id>.md`, and ends. The next message starts a new run from
   that summary and the messages after it.
5. **A cursor per thread** records the last event a run handled. After a crash
   the next run starts there; nothing is lost or handled twice.
6. **Spend is bounded by the program, not the model.** Limits live in
   `project.toml` `[budget]`:
   - `tool_calls_per_message` (20) and `tool_seconds_per_message` (120) per
     owner message. A refused (blocked) call counts like an executed one: it
     still cost a model call. Past the budget only the tools that let the run
     answer and record (`matrix_send`, `task_*`, `memory_write`) work, ten more
     times; then everything is refused.
   - `turns_per_run` (40): a hard cap on assistant turns in one run. At the cap
     the run ends with status `limit` and the reason is in its log.
   - `daily_cost` (20, USD, UTC day): the cost of every assistant message of
     every run, subagents included, is added up in `state/spend.json`. When the
     ceiling is reached, running runs stop after their current turn, no new
     model run starts (owner messages are recorded as failed), and the owner is
     told once in the owner's room. The program stays up; the next UTC day
     starts at zero.
   - `subagents_per_thread_per_day` (5): `subagent_start` over the cap is
     refused with a reason. Subagents started with no thread share one count.
7. **It acknowledges at once.** The first reply to a new request comes within
   seconds ("received, starting a worker on it"); results follow.

8. **Every owner message is answered, or the owner is told why not.** The
   program tracks, per run, which owner events have been answered: an event
   counts only when a `matrix_send` to the owner's room happened *after* the
   event reached the model's context. An event is marked handled (its thread
   cursor moves) only then; other items (gate output, stall reports) are
   handled when a response has taken them. Before a run waits idle or ends,
   if an owner event is unanswered the model is nudged once with the list of
   ids. If it still does not answer, the program posts through Matrix itself,
   one sentence per event in its thread ("I could not answer $e: <reason>"),
   and ends the run. The same sentence is posted when a run ends in an error
   or at a limit (turn cap, cost ceiling); after an error the items are also
   recorded as failed.

   What this is not: it guarantees that *something* reaches the owner's room
   for each owner event, not that the answer is good or complete. A
   `matrix_send` of any text answers every event the model had seen. A shutdown
   is not an end: events of an interrupted run are read again after the
   restart. If Matrix itself is down the fallback cannot be sent (it is
   logged; the event is then not marked handled after an error, and is not
   lost). A day without model budget (rule 6) is answered by one notice, not
   one per message.

A new topic is a new top-level message, which starts a new thread. A thread is
done when the superagent says so, or after a day without activity; at that
point its outcome is recorded in `instructions.jsonl` and `handoff.md`.
Writing into a done thread opens it again.

### What each run reads

1. The framework's system prompt and the rules, pinned by tree hash.
2. `MEMORY.md`, `handoff.md`, the open instructions.
3. For a thread: its summary if one exists, then its messages. For a scheduled
   job: the job's prompt and the gate's output.

Everything older is fetched with `memory_search` when needed. Because every
run starts from the same small files, the model can be changed (DeepSeek,
Claude, GPT) without changing how the context is built.

### The harness

A small program of our own, using an LLM API, not a general coding harness:
its job is the event loop above, the fixed tools and the context assembly.

- **API keys, any provider.** The owner chooses the model in `project.toml`.
  Someone who prefers Claude uses a Claude API key (the API credits included
  in the Max plan count).
- **Built on an existing agent core, used as a library**, so that provider
  support, streaming and tool calling are not ours to maintain. Decided
  (2026-11-28): pi's libraries (the multi-provider LLM API layer and the
  agent loop), as ordinary package dependencies, in TypeScript. pi's CLI is
  neither used nor modified. The ledger, the scheduler and `agentd` are
  written in TypeScript too, so the framework is one package.
- **Events in:** Koushi's agent IPC push subscription (#2132) for Matrix;
  its own scheduler for `schedules/` (see [Schedules](#schedules)).

## Subagents

The superagent sometimes starts reviewing a worker's PR itself. That is the
same failure as doing the work itself: the diff fills its context, it is busy
while it reads, and the one who planned the work also judges it. A worker
just for reviewing is heavy for most PRs. So the harness has a lighter way to
hand off judgment: **subagents**.

A subagent is a child run inside the harness:

- **its own context:** it starts empty, with a role prompt, the task and the
  material it is given (a PR, an issue, a log), never the superagent's
  conversation;
- **its own tools**, chosen per role from a fixed catalogue, read-only by
  default: read a PR's diff and files, read CI logs, read a repository at a
  commit, post one review or comment. **No shell**: anything that needs to
  build or run tests is a worker's job;
- **its own model and budget:** a role can use a stronger or a cheaper model
  than the superagent, with a limit on tool calls and tokens;
- **a structured result:** for a review, a verdict (`approve`,
  `request_changes`, `comment`) and a list of findings with file and line.

It runs **asynchronously**. The superagent starts it and goes on; the result
arrives as an event in the plan's thread, like a worker's report, and wakes a
run there. A subagent never makes the superagent wait.

Its transcript goes to `runs/` and its result to the run log, like any run.

### Roles are defined per project

```toml
# subagents/reviewer.toml
role   = "Review a PR against the project's rules. Judge correctness, tests and API changes; do not restyle."
model  = "claude-opus"
tools  = ["pr_read", "ci_logs", "repo_read", "review_post"]
budget = { tool_calls = 60 }
result = "review"
```

The framework provides only the mechanism: child runs, the tool catalogue,
the result types, and role files like the one above. **Who reviews what is not
configuration.** It is written in plain words in the project's rules, like any
other rule, for example:

> R12. Every PR is reviewed before merge, never by the superagent. A
> reviewer subagent is enough for most PRs. A PR that needs building,
> benchmarking or running notebooks goes to a Claude Code worker.

The superagent follows that rule when it plans; nothing in the program
encodes it. The same
mechanism serves other judgment that should not sit in the superagent's
context, such as triaging a long issue or reading a failed CI log.

### Keeping the superagent out of reviews

A rule in the prompt is not enough; the tools make it impossible:

- the superagent's `gh` tool reads metadata only (state, checks, reviews,
  labels, titles, comment threads), **not diffs or file contents**;
- a review step (`done_when: review_passed`) is met only by a verdict from a
  subagent or a worker, never from the superagent, and the program records
  which one produced it.

## Advisors

A single superagent cannot understand every repository it runs. An
**advisor** holds that understanding: the conventions, the design history,
the open discussions and what earlier jobs found, for one repository or one
area. It has the least power of any agent: **it answers questions and does
nothing else.**

| | superagent | advisor | worker |
| --- | --- | --- | --- |
| Holds | the task ledger, the owner's instructions | long-term memory of its area | a working directory |
| Does | plans, starts agents, follows up, reports | answers when asked | the work |
| Reads code | no | yes | yes |
| Starts agents | yes, the only one | no | no |
| Writes outside its memory | Matrix, GitHub comments and labels | Matrix replies only | anything its job needs |
| Lives | resident program | a run per question | one job |

- **Same harness, fewer tools.** An advisor is the superagent's program
  started with an advisor role and its own memory directory. It wakes when
  mentioned, runs, answers and ends, like a superagent run. Its tools:
  `matrix_read`, `matrix_send` (replies only), `repo_read`, read-only `gh`,
  `memory_read`, `memory_write`, `memory_search` on its own memory. No task
  tools, no spawning, no GitHub writes, no shell.
- **Its own memory.** `<project>-advisor-<name>/`, a local git repository
  with the same layout as the superagent's memory minus the task ledger. The
  superagent cannot write it and the advisor cannot write the superagent's.
  An advisor reads untrusted text (outside issues and PRs); keeping its notes
  apart keeps that out of the superagent's memory.
- **Who may ask.** The owner, the superagent and workers the superagent
  started. A worker's brief names the advisor to ask ("conventions and
  history: ask @adv-koushi"). Koushi's wake filter enforces the list.
- **How it learns.** An advisor only answers, so others feed it:
  - when a job ends, the superagent sends the worker's report to the
    advisor of that area ("debrief"), and the advisor records what changed
    and what was learned;
  - when a patrol gate of its area reports a change, the advisor gets the
    difference too.
- **Its answers are data.** The superagent weighs an advisor's answer like
  any other input. If an advisor is misled by a hostile issue, the damage is
  a wrong answer, not an action.
- **How many.** Start with one advisor per project; split it by repository
  when its memory grows past what one run can use.

```toml
# advisors/koushi.toml
name   = "adv-koushi"
area   = "Koushi: the Matrix client, its agent IPC and its plugins"
repos  = ["shinaoka/koushi-matrix"]
model  = "claude-sonnet"
askers = ["@superagent:example.org"]   # Matrix ids besides the owner that may ask (the superagent, its workers)
```

Debriefs and patrol diffs are ordinary messages to the advisor on its one intake: a message whose first line
is `advisor-input: debrief [label]` or `advisor-input: patrol-diff [gate]` is recorded, anything else is a
question. The advisor program started with `--role advisor --advisor <name>`; its memory is a directory of its
own, and it refuses to start on a directory that is the superagent's or that holds a task ledger.

Advisors are not subagents. A subagent is a one-off child run for one
judgment (a review) and keeps nothing. An advisor keeps what it learns for
months. A reviewer subagent may ask an advisor, like a worker does.

## Tasks: the ledger the program keeps

The biggest problem of the current setup: work the owner asked for gets
dropped. A series A, B, C, D is requested; A ends with a PR, the PR is never
merged, and B, C and D are forgotten. The owner ends up remembering what was
asked, which is exactly the attention the system should save.

Three causes, all the same mistake:

1. **The model decides when a step is done.** "Opened the PR" passes for "A is
   done".
2. **The model must remember what comes next.** B, C and D exist only in its
   context or a handoff note, and vanish when the context does.
3. **Nobody notices a stall.** Nothing happens until someone asks.

So v2 takes the books away from the model. **The program keeps a structured
task ledger; the model plans, executes and explains.** The ledger is complete
from the start; how it is shown is the model's job (it reads the data and
formats it for Matrix: a list, a table, a text Gantt chart, whatever the owner
asks for).

### Every instruction becomes a task

When the owner asks for something, the superagent records it in the ledger
before anything else: as a plan with steps, as a single task, or as an
explicit "declined, because ...". An instruction that is in neither state is a
bug that the stall check reports. The owner never has to remember what was
asked.

For a series of steps, the superagent writes the plan and shows it to the
owner in the thread; work starts when the owner agrees.

### The data

Two kinds of records, both in the memory directory:

- **Plans** group steps toward one goal ("Koushi 0.9 release").
- **Steps** are the units that get done. A single request is a plan with one
  step.

A step has:

| Field | Meaning |
| --- | --- |
| `id`, `plan`, `title`, `detail` | what it is |
| `after` | step ids it depends on |
| `done_when` | the completion condition, typed (below) |
| `state` | exactly one of `todo`, `active`, `waiting`, `needs_owner`, `done`, `dropped` |
| `owner_of_step` | `superagent`, a worker job, or the owner |
| `waiting_on`, `until` | for `waiting`: what, and the time to check again; required |
| `links` | PRs, issues, the Matrix thread, the worker job |
| `instruction` | the owner's Matrix event that asked for it |
| `planned_start`, `planned_end` | optional, for Gantt-style views |

Completion conditions are typed so that the program can check them:

| `done_when` | Checked by the program as |
| --- | --- |
| `pr_merged {repo, pr}` | the PR is merged (opening it is not enough) |
| `issue_closed {repo, issue}` | the issue is closed as completed |
| `tag_exists {repo, tag}`, `release_published {...}`, `package_published {registry, name, version}` | it exists |
| `ci_green {repo, ref, workflow}` | the latest run passed |
| `review_passed {repo, pr}` | a subagent or worker (not the superagent) recorded `approve` for the PR's head commit |
| `gate {script}` | a project gate script exits 0 |
| `owner_confirms` | the owner said so in Matrix; the event id is recorded |

The PR number for `pr_merged` is filled in when the step's PR is opened. A step
whose condition cannot be checked by a program must say `owner_confirms`.

### Events, not edits

The ledger is an append-only event log, `tasks/events.jsonl`: plan created,
step added, state changed, link added, condition met. Each event has a time,
an actor (`program`, `superagent`, `owner`, a worker) and evidence (a merge
commit, a Matrix event id, a gate's output). The current state is derived from
the log and cached in SQLite (`tasks/state.sqlite`, rebuilt from the log at
any time).

The log keeps what a Gantt chart or a review needs: when each step started,
how long it waited and on what, who moved it, and why.

### What the program enforces

The superagent changes the ledger only through task tools, and the program
refuses what would break it:

- **`done` needs evidence.** For a checkable condition, only the program sets
  `done`, after checking it. `owner_confirms` needs the owner's Matrix event.
- **`waiting` needs `until`.** No step waits without a time at which it is
  checked again.
- **Dependents start by themselves.** When a step becomes `done`, the program
  starts a run for each step whose `after` is now satisfied ("start step B of
  plan X"). The model does not need to remember B.
- **Dropping needs a reason**, and a dropped step that others depend on puts
  the plan in `needs_owner`.

### The stall check

A gate in the framework, run every ten minutes like the patrols:

- checks every `active` and `waiting` step against the world: is the worker
  alive, did the PR or CI move, is a condition now met, has `until` passed;
- marks steps `done` when their condition is met, and starts dependents;
- reports a step as **stalled** when nothing has moved past its threshold (for
  example a merged-ready PR not merged for six hours, a red CI not touched for
  one hour, a dead worker at once);
- reports owner instructions that have no task.

When it reports something, a run in the stall lane wakes the superagent with
the list. For each stalled step the superagent must do one of: act (nudge or
restart the worker, merge, fix), set `waiting` with a reason and an `until`,
or move it to `needs_owner` with one question to the owner. Leaving it as it
was is not an option; the next check reports it again.

### What the owner sees

Everything is a question to the superagent in `#sir`, answered from the
ledger:

- "What is open?" — plans and steps by state.
- "What is stuck?" — stalled steps and why.
- "What do you need from me?" — every `needs_owner` step, each with its
  question.
- "Show the 0.4 plan as a Gantt chart." — formatted from `planned_*` and the
  event history.

Each morning the superagent posts, unasked, only what changed overnight, what
is stalled, and what needs the owner.

## Schedules

The current patrols work well and are kept as they are in spirit: **a cheap
script decides whether the model is needed.**

```toml
# schedules/repo-patrol.toml
name     = "Koushi issue/PR patrol"
schedule = "*/10 * * * *"
gate     = "github-patrol --repos shinaoka/koushi-matrix"
prompt   = "Report what changed. Mark contributions from outside the org first. Do not repeat what was already reported."
report   = "on-change"
```

- **Adding a patrol is adding a file.** The owner writes
  `schedules/<job>.toml` in the configuration and commits it. Nothing is
  registered with the operating system per job.
- **The program runs the schedule itself.** launchd (macOS) or systemd
  (Linux) has one entry: keep the `superagent` program running. The program
  reads `schedules/` at start and when the configuration's git tree hash
  changes, and runs each gate at its time with its own scheduler. One place
  knows every job, on both systems, and the program can tell when it missed
  one.
- The gate prints the current state, deterministically: no times, no
  durations, no random order.
- **The last output is in memory.** When the output differs from the newest
  file in `gates/<job>/`, the program writes it as a new file
  `gates/<job>/<time>.out` and starts a run in the job's lane with the
  difference in the prompt. When it is the same, nothing is written and no
  model is called. Files are added, never overwritten, so the history of what
  a patrol saw is kept with the rest of the memory and costs little: a file
  appears only when something changed.
- A gate that fails (non-zero exit, timeout) does not count as a change; the
  program records the failure and reports it when the same gate has failed
  three times in a row.
- Runs missed while the program or the machine was down are not replayed one
  by one: at start, each job whose time passed runs once. This is reported
  afterwards.

Generic gates (GitHub patrol, working-tree drift) belong to the framework and
take their parameters from the configuration. Project-specific gates live in
the configuration's `gates/`.

## The dispatcher

Only the superagent may start agents, and the rule is enforced by a
program, not by instructions. The **dispatcher** is a small separate process
on the superagent machine:

- It is the only holder of the SSH keys to `agentd` on each machine. The
  superagent, advisors and workers have none, so there is no way around it.
- The superagent calls it over a local socket (`worker_spawn`, ...). Every
  request is checked against `dispatch.toml`; refused requests are answered
  with the reason.
- When it starts an agent it also gives it a Koushi slot account, invites
  that account to the job's room and sets who may wake it. One program does
  all the bookkeeping, so nothing is left half set up.
- Every request, granted or refused, is appended to `dispatch.jsonl`.
- It is a separate process so that a misled superagent cannot change the
  rules it is checked against.

```toml
# dispatch.toml
[caller.superagent]
may_start      = ["claude", "codex", "advisor"]
max_concurrent = { claude = 2, codex = 1 }
cwd_under      = "~/work/koushi/"
needs_owner    = ["advisor"]       # a new advisor needs the owner's yes
```

No judgment is made here: whether to start an agent at all, and for what, is
the superagent's decision. The dispatcher only checks and carries it out.

**Implementation decisions** (the contract above is unchanged; these are what the first implementation had to choose).

- `dispatch.toml` also holds what the example above leaves out: `[koushi] owner_dir`, `[machine.*]` (local, or `ssh` and
  `key`), `[kind.*]` (machine, Koushi template, slot accounts, senders, rooms) and an optional `cwd_root`. A kind is
  known only if a `[kind.*]` defines it; `max_concurrent` may not exceed a kind's slots; `cwd_under` is required and
  absolute. A broken file stops the dispatcher.
- A caller is identified by a per-caller secret file (`callers/<caller>.secret`). The superagent has no more than its own.
- `needs_owner` is an approval token the owner creates (`--dispatcher --approve kind:name`), for one kind and name, one
  use, 24 hours. It is a bearer token, like the other secrets.
- A worker's slot is chosen by the dispatcher from the kind's pool (a `slot_held` or `slot_in_use` slot is skipped).
  The rooms are the kind's standing rooms: Koushi requires the owner to have joined the slot to them (owner-surface D15).
- The agent is stopped before its profile is revoked, and its record is written before it is started, so an agent that
  runs always has a profile and a crash leaves a record the dispatcher can reconcile. A worker `agentd` no longer runs
  keeps its record (to be read) and loses its profile and its place in a limit.
- It relies on `agentd list --json`.

### Where permissions are enforced

| What | Where | Strength |
| --- | --- | --- |
| who can start agents | the dispatcher (only it holds `agentd` keys) | hard |
| who can wake an agent | Koushi's wake filter, per profile: senders not on the list never reach the model | hard |
| who is in which room | room invitations and power levels, set by the dispatcher | hard (Matrix itself) |
| whom an agent should talk to | its instructions | soft; etiquette only |

## agentd

A daemon that keeps CLI agents running in pseudo-terminals, and nothing else.

| Command | Does |
| --- | --- |
| `agentd spawn <kind> --name <n> [--cwd <dir>]` | start a worker of a kind from `workers.toml` |
| `agentd list` | names, kinds, state (running, exited with code), start time |
| `agentd tail <n> [--lines N]` | the current screen and recent scrollback, as text |
| `agentd send <n> <text>` | type into the worker (for a stuck prompt) |
| `agentd kill <n>` | stop it |

- Sessions survive SSH disconnects and `agentd` restarts.
- Each session's scrollback and exit code are written to disk, so a crashed
  worker can be read afterwards.
- No panes, layouts, colours, mouse, or anything else for a person.
- **Implementation, step 1:** a thin wrapper over tmux on a dedicated socket
  (`tmux -L agentd`). tmux's server is mature and survives disconnects; the
  wrapper hides everything else. **Step 2, only if needed:** a small Rust
  daemon that owns the pseudo-terminals itself.
- **Access:** only the dispatcher calls it: on the superagent's machine
  directly; elsewhere over SSH with a key restricted in `authorized_keys` by
  `command="agentd serve-ssh"`, so the dispatcher's key can run `agentd` and
  nothing else.

- **Decided in implementation:** `workers.toml` is `[kind.<name>]` with `command` (argv array), optional `env` table and
  `cwd` (`~`, `{name}`); on a machine it is `~/.config/agentd/workers.toml`. Per worker, `~/.local/state/agentd/<name>/` holds
  `log` (raw terminal output), `exit` (code, or `killed`) and `meta.json`. Exit codes: 0, 1 usage, 2 refused, 3 failed;
  `list --json` is `[{name, kind, state}]` with state `running` or `exited <code>`.

### Workers

- A worker is a CLI agent started by `agentd`: Claude Code, Codex, pi, or
  another. Its kind in `workers.toml` gives the command line and the Koushi
  profile it uses.
- **Subscriptions.** A worker may run Claude Code on the owner's
  subscription, since that is Anthropic's own app. pi with Claude needs an API
  key (third-party harnesses may not use a Claude subscription). Unattended
  parallel use may go beyond ordinary individual use, so keep the number of
  concurrent Claude Code workers small.
- **Matrix.** Each machine has a few worker slot accounts (for example
  `<host>-w1`, `<host>-w2`); a worker uses one slot for its life. The
  superagent opens a thread per job in the work room, mentions the slot, and
  the worker answers there through Koushi's plugin for its harness.
- **Loop guard.** The superagent and workers allow each other to wake them, so
  replies must state mentions explicitly (koushi-matrix#2154), and Koushi
  needs a wake budget (koushi-matrix#2155).

### Rooms

| Room | What happens |
| --- | --- |
| `#sir` | the owner and the superagent; one thread per topic; scheduled reports |
| `#sir-work` | one thread per job, the superagent and the job's worker; advisors are members and answer when mentioned |

The owner can read `#sir-work` to follow a job.

## Security

The trust model is the current one, on purpose.

- **One person.** Koushi's allow-list holds only the owner. Nobody else can
  wake the superagent or a worker.
- **Agents act with the owner's rights** on the owner's machines, as today.
  There are no containers. The remaining risk is unchanged: text from GitHub
  (issues, PRs) can try to steer an agent.
- **Smaller than today in three places.** The superagent has no shell; only
  the dispatcher holds keys to `agentd`, and only for `agentd`; advisors can
  only read and answer.
- **Memory is reviewable.** It is plain text in git; the owner can read and
  revert it. Rules are never written by agents.

If other people join later, this is the first thing to revisit; the v1
archive has the options (containers, credential proxies, merge broker).

## Phases

Koushi goes first (decided 2026-11-29): its own superagent can build and try
the pieces it depends on, and a failed trial would hurt less than in
tensor4all, which is busy. sparse-ir and everything else keep running on the
current orchestrator until their own move.

1. **Superagent only.** On the MacBook Pro that runs the current orchestrator:
   the harness, the Koushi configuration and memory, Koushi's current
   patrols, one advisor for Koushi, and talking to the owner in
   `#sir`, with the task ledger, the stall check and subagents (a reviewer
   for outside PRs) complete from the start.
   No workers yet. For a week it runs beside the current jobs and only
   reports; when the two agree, the current Koushi jobs are paused.
2. **Workers on the same Mac.** The dispatcher, `agentd` (tmux wrapper), one
   Claude Code worker kind, Koushi slot accounts, jobs as threads in
   `#sir-work`, debriefs to the advisor. No SSH yet.
3. **Workers on other machines.** `agentd` over SSH with the restricted key.
   Which machines is decided here.

Koushi needs, by phase:

- Phase 1: agent profiles and the push subscription (#2132), the wake feed
  (#2131), agent tabs (#2130), the canon (#2125). Until they land, the harness
  can long-poll `wait_for_mentions` (#2118, shipped) over MCP; only DM wakes
  need #2131.
- Phase 2: the Claude Code channel adapter (#2126), explicit mentions (#2154),
  the wake budget (#2155), allowed rooms per profile (#2157), and a wake
  filter by sender per profile (not filed yet).
- Later: Codex and pi adapters (#2128, #2127); the Linux headless daemon
  (#2109) for workers on Linux.

The v1 requests #2156 (socket in a container) and #2160 (room state over IPC)
are not needed by v2. #2157 (allowed rooms per profile) is needed again for
advisors and workers.

## Open decisions

1. ~~**Harness base**~~ — decided: pi's libraries, TypeScript.
2. **Run transcripts:** keep `runs/*.jsonl` forever (a few GB a year), or a
   limited time.
3. **Weekly curation:** the superagent updates `MEMORY.md` and the monthly
   summary itself, or proposes and the owner confirms.
4. **The superagent on GitHub:** comments and labels only (proposed), or also
   merges.
5. **Stall thresholds:** the defaults per kind of wait (CI red, PR ready to
   merge, review, worker silent), and whether a plan can override them.
6. **Subagent reviews on GitHub:** a reviewer posts its review on the PR
   itself (with the AI provenance line), or only reports in Matrix and the
   superagent decides what to post.
7. **Names** of the framework, the harness and the daemon.
8. **Koushi issues no longer needed:** close #2156 and #2160, or keep them
   for later.
9. **Advisor model and cost:** which model advisors use, and whether a
   debrief after every job is worth its cost or only after jobs that merged.

## References

- OpenClaw memory: <https://docs.openclaw.ai/concepts/memory>
- Hermes Agent memory: <https://hermes-agent.nousresearch.com/docs/user-guide/features/memory>
- Letta agent memory: <https://docs.letta.com/guides/agents/architectures/memgpt>
- Beads: <https://github.com/steveyegge/beads>
- Koushi agent accounts, umbrella issue: <https://github.com/shinaoka/koushi-matrix/issues/2140>
