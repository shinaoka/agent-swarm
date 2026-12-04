# Agent swarm v2: a superagent, leads, workers

Status: design (2026-12-01), built. The superagent, the lead role (which replaced the advisor role), the dispatcher and
`agentd` run in production: the superagent and four leads on one Mac, workers headless on that Mac and over SSH on three
other machines, with the dispatch lane, `worker_request`/`worker_request_cancel` and `pr_merge`. The phases below are the
order it was built in (see [Phases](#phases)). It replaces
the v1 design in [archive/v1/](archive/v1/design.md). Working names
(`agentd`, `superagent`, the dispatcher) are placeholders.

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
| Agents that plan | One **superagent** for the project: the owner's requests, priorities between leads, and every machine and worker (the only agent that starts workers). It is not in the path of a lead's daily work. |
| Agents responsible for repositories | **Leads**, one per group of repositories, each with its own long-term memory and task ledger. A lead drives its own work: it finds the next step, asks for workers, gets reviews, merges. It takes upstream as given. |
| Agents that work | **Workers**: ordinary CLI agents (Claude Code, Codex, pi, ...) started on a machine by a small daemon. |
| Isolation | None beyond today's: no containers. The trust model is the current one (see [Security](#security)). |
| Talking | Matrix, on the project's own server. The owner uses Koushi. The superagent and the leads are an **appservice** of that server; workers run **headless** under a small runner of our own, which posts every answer to Matrix itself. Agents do not go through Koushi. |
| Starting workers | Leads ask in the shared room; the **superagent** manages all machines, decides in a lane of its own, and starts workers through the **dispatcher**, a program (not an agent) that checks the rules and holds the only keys to `agentd`. |
| Where agents talk | One shared room, `#sir`, for the owner, the superagent and the leads: requests, worker requests, upstream requests, reports. Workers talk to their lead in the lead's work room. |
| Data | Three places: the framework (public), the project configuration (private git), the memory (local git). |
| Judgment | Neither the superagent nor a lead reviews. Reviews go to a **subagent** (a child run in the harness) or a worker, as the project's rules say. |
| Merging | A lead merges in its own repositories, or leaves the merge to a worker, following each repository's own rules (its branch protection and contribution rules). The framework adds no merge rules of its own. The superagent does not merge. |
| Tasks | A ledger per responsible agent, kept by the program: decisions are stored, state is derived from GitHub, and the program always knows who has the ball. |
| First project | Koushi. sparse-ir, tensor4all and the others move only after Koushi runs well. |

## How it fits together

```mermaid
flowchart LR
  you([owner])
  subgraph mac["superagent machine (MacBook Pro)"]
    sa[superagent harness]
    ld[leads: same harness, own ledger and memory]
    disp[dispatcher]
    hs[Matrix server]
    svc[launchd / systemd]
    mem[(memories, local git)]
    cfg[(project config)]
    hs -- "appservice push" --> sa & ld
    ld -- "worker requests" --> sa
    svc -- keeps alive --> hs & sa & ld & disp
    sa -- "spawn requests (local socket)" --> disp
    sa --- mem
    ld --- mem
    cfg --> sa
  end
  subgraph host["worker machine (the same Mac in phase 2)"]
    agentd[agentd]
    w1[worker: claude]
    w2[worker: codex]
    agentd --> w1 & w2
  end
  disp -- "SSH: spawn / list / tail / kill" --> agentd
  w1 & w2 <-- "Matrix (worker runner, over Tailscale)" --> hs
  you -. Koushi .-> hs
```

- You, the superagent and the leads share one Matrix room, `#sir`.
- A lead plans the work of its repositories and asks the superagent for
  workers. The superagent decides and starts them through the dispatcher,
  which checks the rules and runs `agentd` over SSH. The lead briefs the
  worker in Matrix and follows it; the worker answers on its own account.
- `agentd` is used for the life cycle (start, stop, status) and for looking at
  a worker's screen when it is stuck. Conversation goes through Matrix.

## Three kinds of data

| | Framework | Project configuration | Memory |
| --- | --- | --- | --- |
| Holds | harness, `agentd`, gate scripts that are generic, file formats, prompts | the project's purpose, repositories, rooms, rules (including the owner's decision profile), schedules, machines | handoff, instructions, decisions, the worklog, run transcripts |
| Written by | developers | **the owner** (agents only propose) | **the superagent**; each lead its own |
| Changes | per release | now and then | every run |
| Where | public repository, open source | private git repository, one per project to start | local git repository on the superagent machine, no remote, plus encrypted backup |

The superagent is started with the paths of a configuration directory and a
memory directory. Nothing else tells it which project it serves. Each lead
is started the same way, with the same configuration and a memory directory
of its own (see [Leads](#leads)).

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
  rules/facts/cluster.md         the machines: CPU, cores, memory, GPU, role,
                                 access, measurement protocol, toolchains
  rules/facts/shared/            facts every worker gets a copy of (below)
  schedules/<job>.toml           one file per scheduled job
  gates/                         project-specific gate scripts, if any
  workers.toml                   worker kinds: command, environment
  subagents/<role>.toml          subagent roles: prompt, model, tools, budget
  leads/<name>.toml              leads: repositories, upstream, model
  kinds/<kind>.toml              project-specific task kinds, if any
  dispatch.toml                  limits per kind and lead (read by the dispatcher)
  machines.toml                  the machines as data: host, kinds, slots,
                                 lanes (read by the superagent's dispatch lane)
```

**Facts about the cluster are configuration, not memory.** The owner writes
them; the superagent and the leads read them with `config_read`. What changes
by the minute (which machine is free, which worker runs) is not stored at
all: the dispatch lane derives it from `agentd list` each time. What an agent
learns about a machine ("the GPU driver on ws2 is old") goes into its memory
as a proposal, and the owner moves it into `rules/facts/` if it holds.

| | superagent memory | a lead's memory | configuration |
| --- | --- | --- | --- |
| superagent | read, write | its ledger, read | read |
| lead | no | read, write | read |
| worker | no | no | a copy of `rules/facts/shared/` in its slot |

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
  ledger/decisions/*.jsonl       consequential decisions with the rule ids used
  ledger/verdicts/*.jsonl        rejections confirmed by the owner
  proposals/<date>-<name>.md     a proposed rule, gate or schedule change; writing it posts its body to the
                                 owner in Matrix; only the owner applies it (an agent never edits the configuration)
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
  Each commit's author and committer is the role that wrote it
  (`superagent`, `lead-<name>`). Commits are asynchronous, so they never block
  another lane. "Nothing to commit" is normal; any other git failure (a lock,
  a corrupt repository, a hook) is reported once to the run log (a lead also
  records it in its own memory), never swallowed.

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
| `matrix_read`, `matrix_send` | `#sir` and the work rooms; `matrix_send` always states whom it mentions |
| `worker_spawn`, `worker_list`, `worker_tail`, `worker_send`, `worker_kill` | the dispatcher, which runs `agentd`; usually on a lead's request |
| `gh` (metadata only: state, checks, reviews, labels; comments and labels) | GitHub; no diffs or file contents |
| `subagent_start` | hand a review or other judgment to a subagent role; the result arrives later as an event |
| `task_plan`, `task_add`, `task_update`, `task_query`, `owner_confirm` | the task ledger; the program checks every change |
| `memory_read`, `memory_write`, `memory_search` | its memory directory |
| `scratch_read`, `scratch_write` | drafts in this run's scratch directory; nothing there can be run |
| `config_read` | the project configuration |

It has no shell and cannot edit code. Anything longer than a quick look goes
to a worker. This is what keeps it responsive: it cannot start ten minutes of
work, because it has no tool to do it with.

### Where files go

The superagent and the leads write files, but never run them. A one-off
script, even a short one, is a worker's job.

| What | Who | Where |
| --- | --- | --- |
| a script to write and run once (collect data, check something) | a worker | the worker's working directory |
| drafts: an issue text, a report, a plan | the superagent or a lead | `scratch/<run-id>/` |
| what must be kept | the superagent or a lead | its own memory: `log/`, `MEMORY.md`, ... |
| a new gate, rule or schedule | the superagent or a lead proposes, the owner adopts | memory `proposals/`, then the configuration |

- **Scratch** is `~/.local/state/agent-swarm/<project>/scratch/<run-id>/`,
  outside the memory, because the memory is never edited or deleted and
  drafts are. A run writes only in its own directory. Scratch directories are
  deleted 30 days after their run ends; a run copies whatever must stay into
  the memory before it ends.
- **A worker's working directory** is its slot's directory,
  `~/projects/workers/<host>-wN/` (see [Workers](#workers)), emptied and
  filled with fresh clones before each job.
- **A useful script becomes a gate by proposal.** A worker that wrote a
  script worth repeating says so in its report. Its lead writes a
  proposal into `proposals/`, and the owner copies it into `gates/` and
  `schedules/` in the configuration. The configuration never contains what an
  agent wrote directly.
- Starting a worker for a small script costs a few seconds. If that proves
  too slow, a long-lived utility worker on the superagent's machine can be
  reused; the superagent and the leads do not get a way to run code.

### What is resident, and what wakes

Two things are easy to confuse:

- **Resident:** the `superagent` program, one process for the superagent
  and one per lead (the same program in another role), on the superagent
  machine, always running. It is not a model. It waits for events,
  keeps the table of active runs, runs the scheduled gates, and starts runs.
  While it waits it costs nothing.
- **Not resident:** the conversation with the model. "Waking the superagent"
  means that the program starts a **run** inside itself: it builds the
  context, calls the LLM API in a loop with the fixed tools, and ends. The
  model works only while it is being called.

Workers are different. A worker is a real CLI process (Claude Code, Codex,
pi) kept running by `agentd` in a terminal. A Matrix message reaches it
through the worker runner, which runs the CLI headless and hands it the
message as its next turn (see [How agents reach Matrix](#how-agents-reach-matrix)).

One request, end to end:

```mermaid
sequenceDiagram
  actor O as owner
  participant S as superagent
  participant Ld as lead-koushi
  participant D as dispatcher
  participant W as worker (Claude Code, w1)
  participant R as reviewer subagent
  O->>S: "#sir: koushi CI on macOS is red, find out why"
  S->>S: run for the thread: record the instruction, plan one step owned by lead-koushi
  S->>Ld: "#sir: @lead-koushi macOS CI" (step ci-mac)
  S-->>O: "Received; lead-koushi has it"
  Ld->>Ld: read the CI logs; plan; ledger step pr_merged
  Ld->>S: "#sir: worker request" (claude, step ci-mac, priority, brief)
  S->>S: dispatch lane: pick machine and slot mac1-w1
  S->>D: spawn claude for lead-koushi
  D->>D: check dispatch.toml; prepare mac1-w1's directory; invite to #sir-koushi
  D->>W: agentd spawn (over SSH)
  S-->>Ld: "job-17 started as w1"
  Ld->>W: brief in #sir-koushi, thread job-17
  W->>W: investigates, opens PR #2201
  W->>Ld: report in the job thread
  Ld->>R: subagent_start(reviewer, PR #2201)
  R-->>Ld: approve (head 9f3c)
  Ld->>Ld: merge, as the repository's rules require (GitHub enforces branch protection)
  Ld-->>O: "#sir: cause and the merged fix" (the program saw the merge; step ci-mac done)
```

Messages go through the Matrix server; the arrows leave that out. After the
first hand-over the superagent appears only once, to place the worker. The
superagent never reads the diff; the lead reads it to follow the work but
its own opinion does not pass the review.

A scheduled job starts the same way: the program's own scheduler runs the
gate every ten minutes, and only when its output changed does it start a run
in the job's lane, of the superagent or of the lead the job belongs to.

### Runs, not a long-lived session

There is no process that holds a conversation for weeks. Something happens
(a message, a timer, a worker's report), and a **run** starts, does its part
and ends. The conversation itself lives in Matrix; the superagent's continuity
lives in its memory.

What wakes a run, and which **lane** it runs in:

| Event | Lane | Concurrency |
| --- | --- | --- |
| a message in the owner's room | the message's thread | one run per thread; threads run in parallel |
| a worker's message (to its lead) | the job's thread | same |
| a lead's worker request (to the superagent), a stalled request, or a worker that ended (`workerEnded`: **not wired yet**) | the **dispatch lane** (`job:dispatch`) | one run at a time; it takes every pending request together (a per-lead lane would let two leads' runs choose the same machine); a wake that arrives while one is waiting for its run adds nothing |
| a scheduled job fired | that job | one run per job; if the last run is still going, this one is skipped |
| a step became ready, or the stall check reported | the plan's thread | one run per thread, as above |

The rules for a thread:

1. **One run per thread at a time.** That run owns the thread.
2. **New messages reach the running run.** Between steps (after each model
   response, after each tool call) the run takes new messages in its thread
   into its context. The owner can keep writing; the same run answers.
3. **A run ends when everything is answered and nothing has arrived for an
   hour.** While it waits it costs nothing: it waits for the server's next
   push, not on the model.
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
   - Each assistant message is priced from its reported token kinds (input, output, cache read, cache
     write) at the model's rates; a custom model may declare `[[models.custom.cost.windows]]` — UTC time
     bands with their own rates — so a provider's peak/off-peak pricing is billed as it is. The cache read
     is priced at its own (lower) rate, so the cache ratio shows up in the cost.
   - `daily_cost` (20, USD, UTC day): the cost of every assistant message of
     every run, subagents included, is added up in `state/spend.json`. The
     ceiling is a **warning, not a stop**: when it is reached the owner is told
     once in the owner's room (with the budget's name and the amount spent),
     and the runs continue — the per-message tool budget and the turns per run
     still bound each run. The next UTC day starts at zero.
   - `subagents_per_thread_per_day` (5): `subagent_start` over the cap is
     refused with a reason. Subagents started with no thread share one count.
   - These limits apply per agent: the superagent and each lead have their
     own `daily_cost` and subagent counts (`[budget.lead.<name>]` may set
     them and the per-message tool budget), and `[budget] project_daily_cost`
     caps the sum. Each agent writes its day's cost to
     `<project state>/spend/<agent>.json`; the project total is the sum of
     today's files. The project ceiling is a warning too: the owner is told
     once, and the agents keep running. The warning names the budget it hit.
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

   **An acknowledgement is not an answer.** A `matrix_send` with `ack: true`
   opens the run ("on it: …") and satisfies the gate that lets the model work,
   but it does not settle the event: the answer is a send without `ack`. So a
   run that only acknowledges gets the fallback sentence above, and work that
   takes more than a minute or two is answered in two phases (what is coming,
   then the result), while a question is answered in one message.

   The fallback never contradicts the ledger: an event already recorded as `answered` gets no "I could not answer" line
   (the program logs it and stays silent) — a question answered at 11:05:20 must not be denied at 11:05:35.

   What this is not: it guarantees that *something* reaches the owner's room
   for each owner event, not that the answer is good or complete. A
   `matrix_send` of any text (without `ack`) answers every event the model had seen. A shutdown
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

A run's **system prompt** (the fixed prefix) carries the framework prompt, the project, the rules tree, and `MEMORY.md`:
they change rarely, and putting them before the per-run conversation lets the provider's prefix cache carry them from
run to run. The **handoff** (`handoff.md`, the current picture) changes as the work moves and is in the run's own
message instead: a changed system prompt would throw the cached prefix away on every run. Its first message carries the open instructions and steps, the
thread's messages since its last run, and — for the superagent — the **owner room's recent messages** (the last thirty,
including its own, each body clipped to 800 characters),
because `#sir` is a flat timeline where every top-level message starts its own thread: a follow-up that says "the rule
you just gave" refers to something the run can see. Further back, `matrix_read` reads a thread or a room's history (up to
200 messages per call) from the program's log — what the program has seen, not the server's whole archive. The
instructions say so: a message that refers to something the run does not see ("as I said", "the rule you just gave")
is looked up first, never reconstructed from memory.

1. The framework's system prompt for its role and the rules, pinned by tree
   hash.
2. Its own `MEMORY.md`, `handoff.md`, and open instructions (the
   superagent's from the owner; a lead's from the owner and the superagent).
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
- **Events in:** the Matrix server pushes events to the program as an
  appservice (see [How agents reach Matrix](#how-agents-reach-matrix)); its
  own scheduler runs `schedules/` (see [Schedules](#schedules)).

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

> R12. Every PR is reviewed before merge, never by the superagent or a
> lead. A reviewer subagent is enough for most PRs. A PR that needs
> building, benchmarking or running notebooks goes to a Claude Code worker.

The superagent and the leads follow that rule when they plan; nothing in the
program encodes it. The same
mechanism serves other judgment that should not sit in the superagent's
context, such as triaging a long issue or reading a failed CI log.

### Keeping planners out of reviews

A rule in the prompt is not enough; the tools make it impossible:

- the superagent's `gh` tool reads metadata only (state, checks, reviews,
  labels, titles, comment threads, an issue's text as data), **not diffs or
  file contents**;
- a lead reads diffs, but has no tool that records a verdict;
- a review step (`done_when: review_passed`) is met only by a verdict from a
  subagent or a worker, never from the superagent or a lead, and the program
  records which one produced it.

## Leads

A single superagent cannot understand every repository it runs. A **lead**
is responsible for one group of repositories: it knows their conventions,
design history and open discussions, plans their part of the work, has
workers do it, and follows it until it is done.

| | superagent | lead | worker |
| --- | --- | --- | --- |
| Responsible for | the whole project, the owner's requests, priorities between leads | one group of repositories | one job |
| Holds | its task ledger, the owner's instructions | its own task ledger and long-term memory | a working directory |
| Reads code, diffs, CI logs | no | yes, its own repositories | yes |
| Starts workers | **yes, the only one** | asks the superagent | no |
| Writes | Matrix, GitHub comments and labels | Matrix; **everything** on its own repositories (issues, PRs, labels, merges, tags, releases); its memory | whatever its job needs |
| Shell | no | no | yes |
| Lives | resident program | resident program; runs when woken | one job |

- **Same harness, another role.** A lead is the superagent's program started
  with `--role lead --lead <name>`, its own memory directory and its own task
  ledger. It wakes when mentioned, like the superagent, and runs by the same
  thread rules. Its tools: `matrix_read`, `matrix_send`, `repo_read`,
  `pr_read` (a PR's diff, review comments and threads), `ci_logs` (the failed
  jobs' logs of a run), `gh` (read anywhere; on its own repositories also
  write: issues, PRs, labels, closing, merges, tags, releases; see
  see [Merging](#merging)), `task_*` on its own ledger, `memory_*` on its own memory,
  `subagent_start` (reviews of its repositories), `worker_request`,
  `upstream_request`,
  `scratch_*`, `config_read`. No shell, and it cannot start agents.
- **Why it reads diffs and logs.** A lead is responsible for its
  repositories, so it must see why a PR is held: what a review asked for,
  which test failed and why. That is what it needs to brief a worker for the
  fix, or to tell the owner what is wrong. The readers are the subagents'
  (`prDiff`, `ciLogs`, `repoFile`), read on the lead's `repos` and `upstream`, write on `repos` only (the maintainer's rule: a lead must see upstream to brief `upstream_request`; the earlier "own repositories only" wording is replaced);
  everything read is data, not instructions. Reading a diff is not
  reviewing it: `review_passed` still needs a reviewer's verdict.
- **It drives its own work.** Leads exist so that work moves in parallel; a
  lead that waits to be told is a bottleneck. The program wakes a lead not
  only when it is mentioned but whenever its work can move: a step of its
  became `ready`, the ball came back to it, a worker of its finished or
  died, a patrol of its repositories saw a change, a worker request of its
  was answered. A woken lead takes its ready steps in priority order and asks
  for workers for them. A lead with ready steps and no request or worker for
  them is reported by the stall check.
- **Full authority in its repositories.** A lead may do in its own
  repositories everything the owner's GitHub access allows: open, edit,
  label and close issues and PRs, merge, tag and publish releases. It plans
  and starts work without asking; there is no approval step for plans. It
  asks the owner only what the project's rules reserve for the owner, if
  any. Merges follow the repository's own rules (see [Merging](#merging)).
- **It creates its own work.** Besides what the owner and the superagent
  ask, every open issue of its repositories and every red CI on a default
  branch is its work: it triages it, plans it into steps, or closes it with
  a reason. Keeping its repositories healthy is its job, not only carrying
  out requests.
- **Work goes to workers.** A lead asks for a worker in `#sir` with
  `worker_request` (kind, repository, the step it serves, a brief, and the
  step's priority). The superagent decides and starts the worker (see
  [Starting workers](#starting-workers)). The brief of the request opens the
  job thread in the lead's work room, and the lead follows the worker there. The
  worker reports to the lead.
- **Upstream is given.** A lead changes only its own repositories. When it
  needs a change upstream (a repository of another lead, or outside the
  project), it does not patch it: it asks the upstream lead in `#sir`
  (`upstream_request`), or opens an issue upstream. A request to another lead
  is not only a message: the program adds a step to the upstream lead's
  ledger ("requested by lead A") and a linked `waiting` step to the
  requester's, so an upstream lead that leaves it is stalled in its own
  ledger, and the requester's step moves when it is done. Its workers get
  working directories only under its own repositories, which the dispatcher
  enforces.
- **Its own memory.** `<project>-lead-<name>/`, a local git repository with
  the superagent memory's layout. A lead reads untrusted text (outside issues
  and PRs) all the time; keeping its notes apart keeps that out of the
  superagent's memory. Workers' reports go into it directly, since the lead
  is the one they report to.
- **Direct messages from the owner.** The owner often asks a lead for
  work that needs no superagent. Besides mentioning it in `#sir`, the owner
  can open a DM with a lead:
  - in a DM of the owner and one agent, **every owner message wakes the
    agent**, without a mention; a new top-level message is a new thread,
    with the same thread rules as `#sir`;
  - the lead records the request in its own ledger like any instruction, so
    the superagent sees it when it reads the leads' ledgers (the morning
    digest, "what is stuck?"); nothing is relayed through the superagent;
  - the lead answers in the DM;
  - only the owner is heard in a DM. Agents never talk to each other in
    DMs: what agents say to each other stays in `#sir` and the work rooms,
    where the owner can see it. The superagent takes owner DMs the same
    way.
- **In `#sir`.** The owner, the superagent and all leads talk in `#sir`:
  requests, worker requests, upstream requests and results, so the owner
  sees the coordination as it happens. A lead reports the results of its
  repositories there itself, without going through the superagent. In the
  room a lead reacts only when it is mentioned; its own work wakes it as
  above.
- **Its own budget.** Spend limits (cost per day, subagents per day, tool
  calls per message) are per agent, so one busy lead's warning is not the
  others'. The cost ceilings warn (the owner is told once); the project has an
  overall ceiling on top.
- **Who may wake it.** The owner, the superagent, other leads and its own
  workers. The program checks the sender of every pushed event against the
  list before anything reaches the model.
- **How many.** The Koushi trial has one lead, so two levels. Several leads
  are tried when sparse-ir or tensor4all moves.

```toml
# leads/koushi.toml
name     = "lead-koushi"
repos    = ["shinaoka/koushi-matrix"]
upstream = []                      # repositories it depends on but must not change
model    = "claude-sonnet"
```

The advisor role built first (`--role advisor`, seven read-only tools, its
own memory, the `advisor-input:` intake for debriefs and patrol differences)
is the start of this role; a lead adds the task tools, `worker_request`,
`pr_read`, `ci_logs`, `upstream_request`, and full GitHub write
access on its own repositories.

**Decided in implementation** (the lead role, item 1 of the leads brief).

- The advisor role is replaced, not kept as an alias: `--role advisor` is an error that says to use `--role lead`;
  `advisors/<name>.toml` became `leads/<name>.toml` (`area` dropped, `upstream` added) and the intake header
  `advisor-input:` became `lead-input:` (`debrief`, `patrol-diff`). One tool table with two role columns, no second table.
- `repos` must be repositories of the project; `upstream` may be anything (another lead's repositories, or outside the
  project) and may not overlap `repos`. Reads (`repo_read`, `pr_read`, `ci_logs`, `gh` pr/issue/open) go to either; `gh`
  comment and label and `pr_merge` only to `repos`; a lead's subagents read `repos` and `upstream` too (write nothing); a repository in neither is refused for every tool,
  with the reason. The readers are the subagents' (`prDiff`, `ciLogs`, `repoFile`); `pr_read` adds one new reader,
  `prDiscussion` (reviews, comments, inline review threads), because the diff alone does not say why a PR is held.
- The lead has no ledger-actor privileges beyond its own: its ledger events are recorded as `lead:<name>`, a verdict by
  `lead:*` is refused, and `review_passed` ignores it.
- Its memory is the superagent memory's layout plus a `.lead` marker naming it. A start is refused on the superagent's
  memory (named, or the `<project>-memory` convention) and on any non-empty directory without its own marker; the check
  does not depend on anyone naming the right path.
- **Wake.** `askers` in `leads/<name>.toml` lists the Matrix ids besides the owner (the superagent, other leads, its
  workers). The daemon ignores a message from anyone else. With the appservice, this check is the boundary (before,
  Koushi's wake filter was). An optional `account_id` makes the lead run as its own Matrix account.
- `matrix_send` is a reply in the thread the lead was woken in, to the room that thread lives in. Briefing a worker in a
  work room needs a send to another room; it comes with `worker_request` (item 2).
- Only the owner's messages are recorded as instructions (`instructions.jsonl`); what the superagent, other leads and
  workers say is data the lead weighs.

**Decided in implementation** (item 1 of the new leads brief: tools, wakes, own work).

- `upstream_request` against the phase-1 ledger: a request message in `#sir` mentioning the upstream lead (`to`), and a
  linked `waiting` step in the requester's own ledger, one-step plan owned by `upstream:<repo>`, whose `done_when` the
  caller must give (what it will observe upstream). The step in the upstream lead's ledger is **not** created: a ledger
  is one lead's own and no lead writes another's. The answer says so. That half comes with the ledger v2.
- `gh` on a lead's own repositories writes: comment, label, unlabel, create issue, create PR (from an existing branch; a
  lead has no shell to push one), edit, close, lightweight tag, release. Upstream writes, merge, review, delete and any
  free-form API call are refused with the reason.
- A lead reports in `#sir` itself: `matrix_send` replies in the thread, or with `report: true` posts a new top-level
  message in the shared room; a run the program started has no thread, so it can only report.
- The superagent answers the owner **at the top level** of `#sir` (or of the DM), not in a thread: the owner reads the
  timeline, and a thread's replies are easy to miss in a client. A run woken by a colleague keeps its thread (the lead
  follows up there), and the work rooms' job threads are unchanged. `matrix_send` decides by who woke the run;
  an explicit `thread` still wins.
- The program wakes a lead through one scheduler (the same `Scheduler` class, one internal ten-minute job) and three
  entry points on the lead's program: `wakeForStep(stepId, reason)`, `wakeForWorker(worker, finished|died)` and
  `wakeForPatrol(gate, diff)`. All ready work (steps just settled, steps newly ready, and open issues or red default-branch CI of its repositories that no step names) goes into ONE lane, `job:work`, as one item with the ready steps oldest first, so one run decides what to do; a lane per step would start unordered parallel runs. Priority order waits for a priority field in the ledger v2 (the one place to sort is `wakeForWork`). The own-work listing runs at most every thirty minutes and repeats an item no sooner than a day. Live: step `ready`, `settled` and `stalled` (the phase-1 ledger can express them), a worker event and
  a patrol change (called, and reachable as `lead-input: worker-event|patrol-diff`; nothing in the superagent's scheduler
  is pointed at a lead yet, because a schedule has no lead). Wired but unreachable until the ledger v2: `ball_returned`,
  `request_answered`, `github_event`.
- The plan-approval rule is gone from the ledger for every role: `Plan.approved`, `approvePlan`, the `approve` option of
  `task_update`, the `not approved` refusal and the prompt line are removed; steps of a plan start when their
  dependencies are done. `plan_approved` stays as a legacy event type so an old log replays.

### Merging

A lead is responsible for its repositories, so it merges there. It may also
leave the merge to a worker, for example one that is still fixing the PR.

**The rules for merging belong to the repository, not to this framework.**
What must hold before a merge (which checks, how many reviews, whether the
owner must agree, which CI runs before and which after merging) differs
between repositories and changes over time, so it lives where the
repository keeps it:

- **Branch protection and rulesets on GitHub.** Required checks and required
  reviews are enforced by GitHub itself; a merge that breaks them fails,
  whoever tries it.
- **The repository's contribution rules** (`AGENTS.md`, `CONTRIBUTING.md`,
  the project's rule book). The lead reads them and follows them, like a
  maintainer would.

The program checks only that the repository is one of the lead's own. The
merge method is the repository's default. When a worker merges, the same
repository rules are in its brief. The ledger sees the merge either way:
`pr_merged` is met when the program observes it, whoever pressed the
button.

Leads are not subagents. A subagent is a one-off child run for one judgment
(a review) and keeps nothing. A lead keeps its repositories' history for
months and owns their work.

## Tasks: the ledger the program keeps

The biggest problem of the current setup: work the owner asked for gets
dropped. A series A, B, C, D is requested; A ends with a PR, the PR waits for
a fix after review, nobody picks it up, and B, C and D are forgotten. The
owner ends up remembering what was asked, which is exactly the attention the
system should save.

The current orchestrator already has tasks and chains (dependency graphs of
issue nodes), and around them about 3,000 lines of audit scripts. Their
comments record what went wrong:

1. A node was marked done because one of three PRs for its issue merged.
2. Several nodes share one issue; resolving them through the issue made all
   of them look done, including two with no PR.
3. A merged intermediate PR (data, a pin) closed the task whose real PR was
   still open.
4. A compile error in one PR held two PRs stacked on it for three days;
   every PR was looked at on its own.
5. Draft PRs and PRs without a closing reference stayed "suspect" for ever.
6. Nodes stayed `working` after their worker was gone.
7. Work marked done because the worker said so; items left the queue
   silently.

Behind all of them is one choice: **state is stored, then audited against
GitHub afterwards**, and stored state always goes stale. v2 keeps the good
parts (one row per task, a handle that carries its state, dependencies
declared by hand because a dependency is a decision, nothing allowed to
disappear) and changes that choice.

### Principles

1. **The program keeps the books; the model plans and explains.** How the
   ledger is shown (a list, a table, a text Gantt chart) is the model's job.
2. **Store decisions, derive observations.** Stored: what was planned, who
   owns it, the dependencies, waits with their `until`, why something was
   parked or dropped. Derived on every check from the handles: whether a step
   is ready, in review or done, and who must act next. No audit script is
   needed to repair what was never stored.
3. **One ledger format, one ledger per responsible agent.** The superagent
   and each lead keep their own, in their own memory. A chain is not a second
   file: it is a plan, a named graph of steps in the same ledger.
4. **A fixed core, open kinds.** Every step has the same few fields the
   program checks. What a step *is* (a PR, an issue, a release, a job, a
   decision, ...) is a `kind`, defined in a file, so new kinds need no change
   to the format.

### Every instruction becomes a task

When the owner asks for something, the superagent (or the lead the owner
asked directly) records it before anything else: as a plan with steps, a
single task, or an explicit "declined, because ...". A plan's steps that
belong to a lead are delegated as steps owned by that lead; the lead plans
them further in its own ledger and starts at once. An instruction that is in
none of these states is reported by the stall check.

A hand-off from the superagent to a lead is not an instruction of the owner and
is not refused as one. The lead's program records the message as a
**delegation** (`delegations.jsonl` of the lead's memory, apart from
`instructions.jsonl`); `task_plan` accepts its event id as `instruction`, and the
steps then carry `delegated_by: {from: "superagent", event}` and no owner
`instruction`. Only the owner's own messages are instructions.

Work also enters a lead's ledger from a lead's own initiative (every open
issue of its repositories, red CI) and from another lead's
`upstream_request`.

### The data

```jsonc
{ "id": "lu-step1", "plan": "lu-threads", "title": "LU past 8 threads, step 1",
  "owner": "lead:colmat",
  "kind": "pr",
  "handle": { "repo": "org/colmat", "pr": 812 },
  "after": ["lu-design"],
  "done_when": { "type": "issue_closed", "repo": "org/colmat", "issue": 790 },
  "artifacts": [ { "pr": "org/colmat#805", "role": "pin" } ],
  "waiting": null,
  "lane": "gpu-box",
  "parent": "sa:release-0.9/step-3",
  "notes": "free text, read by the model only" }
```

| Field | Stored or derived | Meaning |
| --- | --- | --- |
| `id`, `plan`, `title`, `notes` | stored | what it is; `notes` and any extra fields are free, read only by the model |
| `owner` | stored | `superagent`, `lead:<name>`, a worker job, or `owner` |
| `kind`, `handle` | stored | what carries the step's state: a PR, an issue, a job, a release, a gate, a decision |
| `after` | stored | step ids it depends on; declared, never guessed |
| `done_when` | stored | the exact target that completes this step (below), written `{ "type": "pr_merged", "repo": ..., "pr": ... }` |
| `artifacts` | stored | intermediate PRs and other output; never complete a step |
| `waiting` | stored | `{on, until}`; required for a wait |
| `parked`, `dropped` | stored | with a reason; `parked` also needs a review date |
| `parent` | stored | the step this one serves: an id of the same ledger, or `sa:<id>` for the superagent's, for a lead's step |
| `lane` | stored, optional | the resource it ties up (a machine, a GPU); two steps on one lane do not run at once |
| state, ball | derived | see below |

**Kinds** are files (`kinds/<kind>.toml` in the framework; a project may add
its own in `<config>/kinds/`, which wins on a name clash): the handle's fields
(`"string"` or `"integer"`, `?` for optional), what the program observes
through it (`observe`: the `pr`, the `issue`, the `worker`), what `done_when`
may say, and a default `done_when` filled from the handle. The first kinds are
`pr`, `issue`, `release`, `job`, `gate` and `decision`. A step whose kind has no
file, or a malformed one, is refused with the reason; a step without a kind
(every phase-1 step) is checked by its `done_when` alone. The stall thresholds
stay in the project configuration (`[stall]`), not in the kind files.

**Completion targets are exact.** A step names what completes *it*, not what
it is about. Several steps may share an issue; each says `pr_merged` of its
own PR, or `issue_closed` when it really is the whole issue. An intermediate
PR goes into `artifacts` and cannot complete anything.

| `done_when` | Checked by the program as |
| --- | --- |
| `pr_merged {repo, pr}` | the PR is merged (opening it is not enough; a draft never is) |
| `issue_closed {repo, issue}` | the issue is closed as completed |
| `tag_exists`, `release_published`, `package_published` | it exists |
| `ci_green {repo, ref, workflow}` | the latest run passed |
| `review_passed {repo, pr}` | a subagent or worker (not the superagent or a lead) recorded `approve` for the PR's head commit |
| `gate {script}` | a project gate script exits 0 |
| `owner_confirms` | the owner said so in Matrix: the model calls `owner_confirm(step, event_id)`; the program checks the message is the owner's, in the step's plan thread (or names the step), newer than the step and not used for another step, then writes `done` itself |
| `children_done` | every step whose `parent` is this one is done (an umbrella) |

### States

| State | How it is reached |
| --- | --- |
| `todo` | created; dependencies not done |
| `ready` | derived: every step in `after` is done |
| `active` | someone works on it |
| `review` | derived: its PR is open and waits for review or a fix |
| `waiting` | on something named, `until` a time |
| `needs_owner` | waits for the owner, with one question |
| `parked` | set aside on purpose, with a reason and a review date |
| `done` | derived: the condition was checked; the evidence is recorded |
| `dropped` | given up, with a reason |

### Who holds the ball

The failure that matters most is a PR that waits for a fix after review and
nobody picks it up. So for every open step the program derives **who must act
next** from what it observes, instead of trusting anyone to remember:

| Observed | The ball is with |
| --- | --- |
| CI red, changes requested, draft | the author: the step's worker (also when the step is stored as `waiting`, `parked` or `needs_owner`) |
| waiting for review | the reviewer: a subagent, a worker or the owner |
| approved and green (or approved, in a repository without CI) | whoever merges: the lead, or the owner |
| stacked on another PR | that PR's ball holder first |
| a dependency in another lead's repositories | that lead |
| a `needs_owner` question | the owner |

Not derived: "unresolved review comments". The observation does not carry them
(GitHub's review decision does: `CHANGES_REQUESTED`), so the row was removed
rather than left without code.

If the ball holder is a worker that no longer runs, the ball goes to the
step's owner (the lead). The lead must then act: restart a worker with the
PR and its review comments, ask the owner, or set a wait with a deadline.
Leaving it is not an option; the next check reports it again.

A worker's job step is done only when its PR is merged, not when the PR is
opened. Stopping the worker is fine; the step stays open, and the ball comes
back to the lead.

### File format and where it lives

The ledger is an append-only event log in JSON Lines, one event per line:

```jsonc
// tasks/events.jsonl: every event has seq, time, actor and type
{"seq":1,"time":"2026-12-01T00:02:11.000Z","actor":"program","type":"schema","version":2}
{"seq":2,"time":"…","actor":"superagent","type":"plan_created","plan":{"id":"p1","title":"Koushi 0.9 release"}}
{"seq":3,"time":"…","actor":"superagent","type":"step_added","step":{"id":"p1.1","plan":"p1","owner":"lead:koushi","kind":"pr","handle":{"repo":"org/koushi"},"after":[],"done_when":{"type":"pr_merged","repo":"org/koushi"}}}
{"seq":4,"time":"…","actor":"lead:koushi","type":"handle_set","step":"p1.1","handle":{"pr":2201}}
{"seq":5,"time":"…","actor":"lead:koushi","type":"state_changed","step":"p1.1","to":"waiting","waiting":{"on":"review","until":"2026-12-01T09:00:00.000Z"}}
{"seq":6,"time":"…","actor":"program","type":"state_changed","step":"p1.1","to":"done","evidence":"org/koushi#2201 merged, commit 1a2b3c4"}
```

The event types are `schema`, `plan_created`, `step_added`, `state_changed`
(`todo`, `active`, `waiting`, `needs_owner`, `parked`, `done`, `dropped`),
`handle_set`, `artifact_added`, `step_edited`, `link_added`,
`condition_updated`, `step_ready`, `review_verdict`, `plan_flagged`,
`plan_unflagged`, `digest_posted`. Only `done` is written by the program alone;
`ready` and `review` are never events.

- Each event has a time, an actor (`program`, `superagent`, a lead, `owner`,
  a worker) and, where it applies, evidence (a merge commit, a Matrix event
  id, a gate's output). Nothing is edited or deleted.
- The current state is replayed from the log in memory when a process starts
  (a few MB a year replay in milliseconds), and the world's side of it (the
  PR, the issue, whether a worker runs) is looked at by every check and kept in
  memory only. There is no database file: a second file would be a place that
  can disagree with the log, and a reader of another agent's ledger must not
  create one in that agent's directory.
- **Where:** in the memory directory of the agent responsible: the
  superagent's memory holds its ledger, each lead's memory holds the lead's.
  Each agent writes only its own; the superagent reads every lead's ledger
  (read-only) to answer across leads and to check umbrellas. One writer per
  file, appends only, so two agents never conflict. In the program the
  writable `Ledger` refuses a memory directory marked as another agent's, and
  another agent's ledger is opened as a `LedgerView`, a class with no write
  method that creates and repairs nothing (a cut last line is skipped, not
  rewritten): no write path exists from the superagent to a lead's ledger.
  (A lead does not read the superagent's steps in this version; the parent
  reference is enough for the superagent's check.)
- **No agent touches the files.** The model only calls task tools. The
  program (the superagent's or the lead's process) checks each call, appends
  the event and updates the cache; `task_query` returns derived state, never
  the file. A process writes only its own ledger; it opens other ledgers
  read-only, and drops a truncated last line, so reading while another
  process appends is safe. This is enforced in the program, not by file
  permissions: every process runs as the owner on the same machine.
- **The program does git.** After every run it commits its own memory
  directory, so `git log` is the audit trail of who decided what, and the
  owner can revert it. Each repository has one writing process, so commits
  never conflict. The commit's author is the role (`superagent`,
  `lead-koushi`), and a failed commit other than "nothing to commit" is
  reported, not ignored. There is no remote and no push; a separate scheduled job
  makes the encrypted backup.
- Growth is a few MB a year. If it ever matters, the log is split by month
  (`tasks/events/<yyyy-mm>.jsonl`).
- Kind definitions are not ledger data: they live in the framework and the
  project configuration.
- **`upstream_request`** is two writes, each by the program that owns the
  ledger. The requester's program adds a linked `waiting` step to its own
  ledger and posts `lead-input: upstream-request` plus one JSON line (from,
  repo, title, brief, `done_when`) in `#sir`. The upstream lead's program reads
  that message, if it comes from one of the lead's `askers` and names one of
  the lead's own repositories, and adds the step ("requested by ...") to its
  own ledger, once per message, as actor `program`. A request left alone is a
  ready step nobody took, which that ledger's stall check reports.

### Migrating a phase-1 ledger

Phase 1 wrote the same file with older shapes: `step_added` carried
`owner_of_step` and `detail`, no `kind`, `handle`, `artifacts`, `parent` or
`lane`; `state_changed` to `waiting` carried `waiting_on` and `until`; there was
no `parked`; plans had `plan_approved` events (read, ignored); the first
event was a `plan_created`.

The migration is **a reader that accepts both, not a rewrite**. The v2 reducer
reads `owner_of_step` as `owner`, `detail` as `notes`, `waiting_on`/`until` as
`waiting: {on, until}`, and a step without a kind as a kind-less step checked by
its `done_when`. Nothing in the old log is touched. The first write by v2 code
appends a `schema` event (`version: 2`) and from then on events are written in
the new shapes; a new log begins with that event. The boundary is therefore one
line.

Rollback: the memory directory is in git, so the owner can revert the commit
range; or truncate `tasks/events.jsonl` at the `schema` event (everything
before it is a whole phase-1 log; phase-1 code ignores event types it does not
know, but cannot read the new shapes after the boundary). What was recorded
after the boundary is lost on rollback, and the state is replayed from the log,
so no other file needs rolling back.

### What the program enforces

Agents change the ledger only through task tools, and the program refuses
what would break it:

- **`done` is never set by an agent.** The program sets it after checking the
  condition. For `owner_confirms` the agent only names the owner's message
  (`owner_confirm`); the program checks it belongs to the step and writes `done`
  as `program`. A tool, not a derive-time check, because the owner's word is an
  event the model has to point at: only it knows which message answers which step.
- **A wait needs `until`; parking needs a review date; dropping needs a
  reason.** A dropped step that others depend on goes to `needs_owner`: the
  plan is flagged for a dependent (`after`), and an umbrella with a dropped child
  goes to `needs_owner` once, with the child named. A `parent` must exist.
- **Dependents start by themselves.** When a step is done, the program wakes
  the owner of each step that became `ready`.
- **A step that names an issue needs a PR that closes it.** A PR attached to
  an `issue_closed` step without a closing reference (`Closes org/repo#n`) is
  reported at once.
- **A lead's step and its parent stay linked.** When a step is done, its
  parent is checked again at once if it is in the same ledger; an umbrella
  (`children_done`) counts its children in the leads' ledgers too, which the
  superagent reads, so it settles at the superagent's next check (at most ten
  minutes). The superagent does not take the lead's word for it.
- **A lead's ready step needs a worker or a worker request** (`handle.worker`,
  `handle.request`). A ready step with neither is reported as unattended.
- **A step's completion must be allowed by its kind**, and its handle must
  match the kind's fields.
- **A plan is a directed acyclic graph.** A step's `after` names any number of predecessors (keys of the same plan,
  or existing step ids, including another plan's) and the step is ready only when **all** of them are done: fan-out and
  fan-in are written by naming them. A cycle — directly, through the plan, or through another plan — is refused when
  the plan or step is created, before anything is written: every step in it would wait forever. `task_query view
  "graph"` prints the shape as Mermaid, so the owner can see what waits for what.
- **Two steps on one lane are not active at once.**

### When the program looks

- **On events.** The GitHub patrol turns a review, a CI result or a merge
  into an event for the step's owner at once, without waiting for the next
  check.
- **Every ten minutes**, the stall check: every open step against the world
  and its kind's stall rules (for example a PR ready to merge for six hours, a
  red CI untouched for one hour, a worker gone at once), and every owner
  instruction without a task. Each report wakes the step's owner, which must
  act, set a wait with a deadline, park it, or ask the owner.

### What the owner sees

Everything is a question in `#sir`, answered from the ledgers:

- "What is open?", "What is stuck?", "Who has the ball on the 0.9 release?"
- "What do you need from me?" — every `needs_owner` step, with its question.
- "Show the 0.9 plan as a Gantt chart." — formatted from the event history.

Each morning the superagent posts, unasked, what changed overnight, what is
stalled, and what needs the owner, across all leads.

## Schedules

The current patrols work well and are kept as they are in spirit: **a cheap
script decides whether the model is needed.**

```toml
# schedules/repo-patrol.toml
name     = "Koushi issue/PR patrol"
owner    = "lead:koushi"            # who runs it and gets the result; default: superagent
schedule = "*/10 * * * *"
gate     = "github-patrol --repos shinaoka/koushi-matrix"
prompt   = "Report what changed. Mark contributions from outside the org first. Do not repeat what was already reported."
report   = "on-change"

# schedules/stale-prs.toml
name     = "PRs left waiting"
owner    = "lead:koushi"
schedule = "0 */3 * * *"
gate     = "github-prs --repos shinaoka/koushi-matrix --idle-hours 24"
subagent = "pr-triage"              # the gate's output goes to this subagent role, not to the lead
prompt   = "For each PR: who has the ball, why it is stuck, the one next action. Nothing else."
report   = "on-change"
```

- **Every agent runs its own schedules.** A job's `owner` is the
  superagent or a lead; each program runs only the jobs it owns, with its
  own scheduler, and the result wakes it in the job's lane. Patrols of a
  lead's repositories belong to that lead, so it hears about its own work
  without the superagent relaying; project-wide jobs stay with the
  superagent.
- **Heavy reading goes to a subagent.** A job that reads a lot (every PR
  of several repositories, long CI logs) names a `subagent` role. When the
  gate's output changed, the program starts that subagent with the
  difference and the prompt; it reads what it needs with its own read-only
  tools in its own context, and returns a short structured result (for
  stale PRs: per PR, who has the ball, why, the next action). Only that
  result reaches the owner's run. The lead's or the superagent's context
  carries the conclusions, not the raw listings.
- **The owner still decides.** The subagent only reports. The owner acts on
  the result: it adds steps to its ledger, asks for a worker, nudges in
  `#sir`, or asks the owner of the project.
- **Agents make their own schedules.** Besides the owner's files in the
  configuration, the superagent and every lead can create, list and remove
  schedules with `schedule_add`, `schedule_list`, `schedule_remove`, on
  their own judgment or when the owner asks (a DM: "check the PRs left
  waiting every three hours"). An agent's schedules live in its own memory
  (`schedules/events.jsonl`, append-only; the active set is derived), so
  `git log` shows who made what and the owner can revert it. The owner of
  such a job is always the agent that made it, and a lead's jobs cover
  only its own repositories. Every creation, change or removal is posted to
  the owner (in the DM it came from, otherwise in `#sir`).
- **Scripts.** A job may name a `gate` (decides whether anything changed)
  and a `prepare` step (shapes the data before a subagent reads it). A
  script may come from the owner (attached in a DM, or in the
  configuration's `gates/`), from a repository (written by a worker and
  merged by that repository's rules, referred to at a pinned commit), or
  from the agent itself (in its memory's `scripts/`). Whatever its source:
  - it is pinned by the hash of its content; a changed script is a new
    script;
  - when an agent adds or changes one, the owner is told in one line (its name
    and sha256); the text stays in the agent's memory, where the owner reads
    it — nothing is swapped silently, and no thread is filled with code;
  - it runs with a timeout, a cap on its output, in a scratch directory,
    and every run is logged;
  - the owner removes it by saying so, or by reverting the agent's memory.
  This adds no power an agent does not already have: under today's trust
  model a lead can already have a worker run anything. It makes that power
  visible and repeatable instead.
- **Limits.** At least ten minutes between runs, a maximum number of
  schedules per agent, and every run's cost counts against the agent's own
  budget.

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

**Times.** `project.toml` names one IANA zone (`timezone`, UTC by default). Every time the
program writes for a person or a model — a request's `asked`/`waiting until`, a schedule's next run, the agents'
prompts — is that zone, with its offset (`2026-12-02 12:17 +09:00`); the ledgers and the book keep UTC ISO
strings. A schedule's cron is wall-clock in that zone, not on the machine.

Generic gates (GitHub patrol, working-tree drift) belong to the framework and
take their parameters from the configuration. Project-specific gates live in
the configuration's `gates/`.

**A patrol of one project is the lead's, not the superagent's.** The lead
decides what to watch (a repository, an issue, a queue), the criteria, how
often to look and where to report (its own work room, and a result the owner
must see goes to the superagent); the superagent creates the wake schedule
when the lead asks for one and reads the results. A patrol that crosses
projects stays with the superagent. The superagent's schedules are therefore
few and cross-project; the project's own checks live in the lead's ledger.

### Schedules as built

How the points above are written down and checked:

- **Where a job goes.** `owner = "lead:<id>"` names `leads/<id>.toml`; an owner
  that is not a configured lead is an error in `--check` (and logged at
  start, the job is run by nobody). A lead's program reloads the
  configuration's schedules and subagent roles at every tick; the rest of
  its configuration is read at start. A lead's job result wakes the lead in
  the lane `job:<job id>` (`wakeForPatrol`).
- **Subagent jobs.** The role must return `text` (`--check` refuses a role
  whose result is a review). The subagent gets the prompt and the change (or
  `prepare`'s output) as its task. It is started before the new output is
  kept: a refused start (budget, the per-day cap, counted per job lane) is a
  failure of the job, and the next fire looks again. A job whose subagent is
  still running is skipped, like a job whose lane is busy. An output that
  became empty (the last idle PR was merged) is kept and wakes nobody. A
  lead's subagent may read only that lead's repositories and its upstream.
  The subagent's cost goes through the owner's own spend, so it counts
  against that agent's `daily_cost` and the project ceiling.
- **`github-prs --repos a/b,c/d --idle-hours N`.** One line per open PR idle at
  least N hours, sorted by repository and number: number, title, author,
  `draft`, `review=`, `checks=`, and `idle>=<h>h`, the idle time rounded down
  to a multiple of N, which is the only part that moves with the clock. No
  idle PR prints nothing.
- **Naming a script.** `gate` and `prepare` start with one of:
  `github-patrol` / `github-prs` (framework); `name[#sha256]` (a file of the
  configuration's `gates/`); `script:<name>#<sha256>` (the agent's memory
  `scripts/<name>`); `repo:<owner>/<repo>@<40-hex commit>:<path>[#<sha256>]`.
  The hash is required for the agent's own scripts. For the other two it is
  optional and checked when given: the configuration's git tree and the commit
  already pin their content. A changed script is refused (exit 126) until the
  job names the new hash; `schedule_add` refuses a hash that is not the
  script's current one.
- **Running one.** The text is read, hashed, copied into a fresh scratch
  directory and run there (cwd an empty subdirectory), stdin closed (a
  `prepare` gets the gate output), with a minimal environment (`PATH`, `HOME`,
  `LANG`, `TMPDIR`: none of the program's tokens). Defaults: 60 s and 1 MiB,
  set in `project.toml` `[schedules]` (`script_timeout_seconds`,
  `script_output_bytes`, `max_per_agent`). Over either limit the process group
  is killed (exit 124 timeout, 125 output). Each run is one line in the
  agent's memory `log/<day>/scripts.md`. A script starts with `#!` and is at
  most 64 KiB.
- **Agent-made jobs.** Ids are lower-case words with dashes; an id of the
  configuration or of the program cannot be used or removed. Adding with an
  existing id of one's own is a change. The owner is told (in the DM the run
  came from, else `#sir`, with a mention) before the change is made; if the
  post fails nothing changes. A lead's jobs, and the repository of a
  `repo:` script, may name only its own repositories (`--repos` of the
  framework gates is checked; an arbitrary `gates/` script is the owner's).
  At least ten minutes between any two runs of a cron, judged over its
  next 400 firings.

## Starting workers

Starting workers is the superagent's job, because it alone sees every
machine and every lead. A separate agent for it would have little to do, so
there is none: the judgment is the superagent's, and the checks are a
program's. Leads must not wait on it, so it is built to be quick.

- **Leads ask in `#sir`.** `worker_request` posts the request in `#sir`
  mentioning the superagent (kind, repository, step, priority, brief), so
  the owner sees it; the program also records it as an event.
- **A lane of its own.** Worker requests go to the superagent's **dispatch
  lane**, apart from the owner's threads, so a long conversation never
  delays a worker. Starting a worker, killing one and answering a request are
  tools of that lane only: a run woken by the owner (or by a lead's report)
  has no such tool, so it answers instead of disappearing into dispatch work.
  Any run can **wake** the lane (`dispatch_wake`): a request that is waiting
  while the lane is idle (after a restart, say) is recovered from the
  conversation, without giving the answering run the power to start a worker. A run there takes every pending request at once and
  decides them together: which go first (by step priority, then age),
  which machine and `lane` are free (`machines.toml`, `agentd list` on each
  machine, the workers already running), whether one must wait. It answers
  each lead in `#sir` with the worker's name or a reason and, for a wait,
  when it will look again.
- **A label is evidence only for the head it was applied to.** `pr_merge` reads the PR's timeline and the head's own
  commit date: a review at the current head passes, and an `xreview:done` label passes only when it was applied **after
  the head was written** — a label applied at 17:14 to a head written at 17:19 covers nothing (rsmpi-rt #11). Who applied
  it cannot be checked while every agent shares one GitHub account; **when** it was applied can, and that is the part the
  incident got wrong. A label from before the head is refused whoever applied it.
- **A lost session is restarted, not mourned.** A worker lives in a tmux session on its machine; if that server dies
  (a reboot, a killed server), the book still holds the job and the slot still holds the brief, the runner's config and
  the work tree, so `reconcile` starts the worker again — bounded to two respawns, after which it is marked ended and the
  stall check's `worker_gone` puts the ball back with the lead. A restart of the programs does not end a worker by
  itself; the helper that restarts them prints which workers are running before it does anything.
- **A replacement is declared and announced.** A request for the same step with a different kind (a stronger reviewer,
  another CLI) is a replacement; it is refused unless its brief names the worker it replaces (or says "replaces"), and
  once it starts the replaced worker is told in its own job thread that the step has a new writer.
- **A label is evidence only for the head it was applied to.** `pr_merge` reads the PR's timeline and the head's own
  commit date: a review at the current head passes, and an `xreview:done` label passes only when it was applied **after
  the head was written** — a label applied at 17:14 to a head written at 17:19 covers nothing (rsmpi-rt #11). Who applied
  it cannot be checked while every agent shares one GitHub account; **when** it was applied can, and that is the part the
  incident got wrong. A label from before the head is refused whoever applied it.
- **A lost session is restarted, not mourned.** A worker lives in a tmux session on its machine; if that server dies
  (a reboot, a killed server), the book still holds the job and the slot still holds the brief, the runner's config and
  the work tree, so `reconcile` starts the worker again — bounded to two respawns, after which it is marked ended and the
  stall check's `worker_gone` puts the ball back with the lead. A restart of the programs does not end a worker by
  itself; the helper that restarts them prints which workers are running before it does anything.
- **A replacement is declared and announced.** A request for the same step with a different kind (a stronger reviewer,
  another CLI) is a replacement; it is refused unless its brief names the worker it replaces (or says "replaces"), and
  once it starts the replaced worker is told in its own job thread that the step has a new writer.
- **One step, one request, one worker, enforced by the program.** A request's
  identity is (lead, step, kind). `worker_request` posts nothing while a request
  for that step is open (any kind) or a worker serves it; the superagent's
  program closes a duplicate request itself with a refusal naming the existing
  one, without a model run; the dispatcher refuses a second live worker of the
  same kind for the same step. A request for the same step with a **different
  kind** is a replacement (a stronger reviewer, a different CLI), not a
  duplicate: it is queued, and the dispatcher lets it start beside the old
  worker. A `waiting` answer keeps the request open, so it cannot be mistaken
  for a lost one and resent. A lead withdraws a request it no longer wants
  (`worker_request_cancel`): the program closes it in the queue (outcome
  `cancelled`) and answers in its thread, without a model run; a request a
  worker already serves is not withdrawn — that worker is ended instead.
- **No request waits silently.** A request not answered within ten minutes,
  or told to wait past its time, is reported by the stall check. When a
  worker ends, the dispatch lane wakes for the waiting requests.
- **The dispatcher checks and carries it out.** A small separate process,
  the only holder of the SSH keys to `agentd`, called by the superagent over
  a local socket. It checks every request against `dispatch.toml` (kinds,
  limits per kind and per machine, repositories that belong to the lead),
  prepares the slot the superagent chose (below), invites the
  slot's account to the lead's work room, sets who may wake it (the lead and
  the superagent), starts it as the worker runner with its config (see
  [How agents reach Matrix](#how-agents-reach-matrix)), and appends every
  request, granted or refused, to `dispatch.jsonl`. It makes no
  judgment, and it is separate so that a misled superagent cannot change the
  rules it is checked against.

```toml
# dispatch.toml
[caller.superagent]
may_start      = ["claude", "codex"]
max_concurrent = { claude = 2, codex = 1 }

[lead.koushi]
repos          = ["org/koushi"]        # the only repositories cloned for this lead's workers
upstream       = ["org/koushi-core"]   # may be cloned too, for reading only
```

There are no worker quotas per lead: with several machines, only the
superagent can see where capacity is, and it moves it to where the work is.

**Implementation decisions** (what the first implementation had to choose).

- `dispatch.toml` also holds `[machine.*]` (local, or `ssh` and `key`) and `[kind.*]` (machine, slots, rooms). The
  first implementation also had `[koushi] owner_dir` and a Koushi template per kind; both go with the appservice. A kind
  is known only if a `[kind.*]` defines it; `max_concurrent` may not exceed a kind's slots. What a lead may clone is
  `[lead.<name>] repos`, not a working-directory rule (the first implementation had `cwd_under` and `cwd_root`). A
  broken file stops the dispatcher.
- **Where the dispatcher learns which slots exist.** From the `slots` of each `[kind.*]`: the local part of the slot
  account is the slot's name (`@mac1-w1:<server>` is `mac1-w1`), and the kind's `machine` is where it runs. The
  superagent reads the same names in `machines.toml`, which lists each machine's kinds and slots; the two files are kept
  in step by the owner (they are read by different processes on purpose).
- A caller is identified by a per-caller secret file (`callers/<caller>.secret`).
- `needs_owner` is an approval token the owner creates (`--dispatcher --approve kind:name`), for one kind and name, one
  use, 24 hours.
- A worker's slot is chosen by the superagent (the first implementation let the dispatcher pick from the kind's
  pool; that moves to the superagent). The appservice joins the slot's user to the lead's work room; no Koushi
  profile is involved.
- The agent is stopped before its access token is revoked, and its record is written before it is started, so a crash
  leaves a record the dispatcher can reconcile. It relies on `agentd list --json`.
- **A job thread that did not start says so.** The thread is opened (the brief, mentioning the slot) before the slot is
  prepared. If preparing the slot, recording the worker or starting the agent then fails, the dispatcher posts a note in
  that thread as the superagent, mentioning the lead (so the lead is told and nothing there looks like a live job); the
  opening message itself stays (it is not redacted). The failed spawn's verdict says whether the note was posted.
- **Slot tokens are revoked.** With the appservice, revoking a slot's profile logs the slot's account out of every device
  (`POST /logout/all`, as that user), so a worker that is dead, killed, replaced or whose spawn failed cannot keep talking
  with its old token. It happens when the dispatcher sees the worker gone (`reconcile`, run by `worker_list`,
  `lead_workers` and every spawn), on `worker_kill` and on a failed spawn; a spawn on a reused slot logs it out again
  before logging in anew, so a restart of the dispatcher loses nothing.
- `[lead.<name>]` is `repos` (required: the repositories that may be cloned for that lead's workers), optionally
  `upstream` (cloned for reading only), `room` (the lead's work room, `#sir-<lead>`) and `user` (the lead's Matrix
  account). A spawn that names a `lead` is checked against that lead's lists: any other repository is refused with
  `repo_not_allowed`, an unknown lead with `unknown_lead`. The worker's profile gets the kind's rooms plus `room`, and the
  kind's senders plus `user` (so the lead and the superagent can wake it). A key such as `max_concurrent` in `[lead.*]`
  stops the dispatcher: there is no per-lead quota. Repositories are cloned only for a worker that has a lead.
- **The dispatcher picks nothing.** `worker_spawn` takes `kind`, `slot`, `lead` and `repos`. The slot is the worker's
  name, its Matrix account, its agentd session and its directory `~/projects/workers/<slot>/`. A slot that is not known
  is refused with `unknown_slot`, one that belongs to another kind (and so another machine) with `slot_kind_mismatch`, one with a
  worker running with `slot_busy`; no other slot is tried, and Koushi's refusal of the chosen slot (`koushi_slot_held`) is
  passed on as it is. The slot's record of an ended worker is replaced by the next job's.
- **Not yet implemented:** the slot directory's preparation (emptying, mirrors, clones, build cache). The dispatcher checks
  the repositories and records them; it does not clone yet. The spawn gate enforces the allow-list; preparing the slot
  (clones, mirrors, facts) is part B (#8). `read_only` on a record is a label, not enforcement: when #8 clones an
  `upstream` repository, the worker's clone must carry **no push credential** (read-only token, push URL disabled).
- **`lead` is the caller's word.** The superagent names the lead in `worker_spawn`, so it can name any lead's repositories
  for any request; there is no tie between a request and a spawn. That is within the trust model (the superagent is the
  dispatcher's caller). A stale book costs at most one rollback, and an unreachable agentd leaves the book as it was.
- **The request, in `#sir`.** `worker_request` (kind, repo, step, `priority` 1 to 9 with 1 the most urgent and 5 the
  default, brief) posts a message that starts with the line `dispatch-input: worker-request`, then `lead:`, `kind:`,
  `repo:`, `step:` and `priority:` lines, a blank line and the brief, mentioning the superagent. Its Matrix event id is
  the request's id. The request is also an event on the **lead's own ledger** (`worker_requested`, then
  `worker_request_answered`): a lead's ledger is the record of what that lead waits for and survives its restart, and no
  lead writes another's. The superagent's program keeps its own queue (`worker-requests.json` in its state directory),
  built from the messages, so a replayed feed adds nothing twice. The lead's tool does not post a request identical to one
  still open; it names the open one.
- **The answer.** The dispatch run answers with `dispatch_answer` (`started` with the worker's name, `waiting` with a
  reason and `look_again_minutes`, or `refused` with a reason). The program posts it in the room and thread of the
  request, mentioning the lead, and its first line (`lead-input: worker-answer <id> <outcome>`) lets the lead's program
  close the request on its ledger before the lead reads it. `started` and `refused` close a request; `waiting` keeps it
  open with its time.
- **Order and stall.** `dispatch_pending` and the run's context list the open requests by priority, then age. The stall
  check reports a request never answered after ten minutes, and one waiting past the time it was given, by waking the
  dispatch lane with that report. A priority is the request's own: steps have no priority field until the ledger v2.
- **Waking on a worker end.** `Daemon.workerEnded(worker, finished|died)` is the entry point (the superagent's side of the
  `wakeForWorker` the leads have); nothing calls it yet (`Dispatcher.reconcile` runs in the dispatcher's process, which has no channel to the superagent), so the
  `waiting` answer does not promise a sooner look and the stall tick is the only wake after a wait. It wakes the lane only when a request is
  open, and only once while the lane's wake is unanswered.
- **`machines.toml`** (project configuration, read by the superagent, no secrets: the dispatcher alone has keys) is the
  machine and slot inventory the dispatch run chooses from: per machine a note, the kinds it suits and its `slots`. It is
  optional.

### Where permissions are enforced

| What | Where | Strength |
| --- | --- | --- |
| who can start workers | the dispatcher (only it holds `agentd` keys; only the superagent may call it) | hard |
| which repositories a lead's workers get | the dispatcher clones only the lead's repositories into the slot | hard for what is cloned; a worker has a shell, so "push only there" is its brief's rule |
| who can wake an agent | the program's sender check on every pushed event (superagent, leads) and the worker runner's (workers) | hard |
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
  another, run headless by the worker runner. Its kind in `workers.toml`
  gives the CLI and its headless options; the runner is configured for it
  when its slot is prepared.
- **A pi worker never holds the provider's key.** The runner of a `pi` worker
  holds the key (the variable named by `--api-key-env`) and starts a localhost
  proxy of its own for that worker: it listens on `127.0.0.1` on a free port,
  forwards only to the one upstream (`--base-url`, same origin and path prefix)
  with the `Authorization: Bearer` header added, and answers only a request that
  carries a random per-start placeholder. pi is started with the proxy's URL, the
  placeholder as its key (in `.agent/pi/models.json`) and an environment without
  the variable: the key is in no file of the slot and not in pi's environment.
  Limit: the runner's own process (the same user) has it, so this keeps the
  key out of what pi's tools see and write, not from a hostile process of the
  same user; separate users or a sandbox are the stronger step.
- **Subscriptions.** A worker may run Claude Code on the owner's
  subscription, since that is Anthropic's own app. pi with Claude needs an API
  key (third-party harnesses may not use a Claude subscription). Unattended
  parallel use may go beyond ordinary individual use, so keep the number of
  concurrent Claude Code workers small.
- **One name for everything.** Each machine has a few **slots**, named
  `<host>-wN` (`mac1-w1`, `mac1-w2`, `ws2-w1`). The name is at once the
  Matrix account (`@mac1-w1:<server>`), the `agentd` session, and the
  directory `~/projects/workers/mac1-w1/`. Slots are reused: a worker holds
  one slot for one job, and the next job on that slot starts clean. The
  host is in the name because Matrix names are unique on the server.
- **The lead talks to the slot.** One thread per job in the lead's work
  room, mentioning the slot; the worker answers there through the worker
  runner. The job id is in the thread, so a reused account's history stays
  readable. The runner needs the thread before it starts, and the lead's
  brief is already in the request, so **the dispatcher opens the thread**: its
  first message is the brief (the superagent passes the request's `brief`
  and `step` to `worker_spawn`), posted as the superagent, mentioning the
  slot only. It is the worker's first turn. The lead follows up in the thread
  (it hears the worker's answers there) and is not woken by the opening
  message. (The earlier wording, "the lead opens a thread", is replaced: the
  lead cannot open it before the slot exists, and a second brief would only
  repeat the first.)

#### The slot's directory

```text
~/projects/workers/                  the only tree the dispatcher may empty
  mac1-w1/                           the slot: emptied, then fresh clones per job
    koushi/
  .mirrors/<owner>/<repo>.git        one bare mirror per repository per machine
  .cache/mac1-w1/target/             build cache per slot, kept across jobs
  .archive/<slot>-<job>-<date>/      what a slot held when it could not be emptied
```

- **A tree of its own.** `~/projects/workers/` is separate from the owner's
  own checkouts in `~/projects/`. The dispatcher deletes nothing outside it.
- **Who does what.** Which machine and which slot a job gets is the
  superagent's decision, like every other part of dispatching. Preparing the
  slot is mechanical, so the dispatcher program does it on the superagent's
  order, never the worker.
- **Before a job, the dispatcher prepares the slot the superagent chose:**
  1. checks that the previous job left nothing: no uncommitted change, no
     stash, no commit that is not pushed. If something is left, it moves the
     directory to `.archive/` and reports it to the superagent and the
     previous job's lead (the ball goes back to that lead); it never
     deletes unpushed work. Gitignored files count as work except
     `target/` and `node_modules/` (build output, at any depth), which are
     removed from a clone before it is kept. The archive is for reading the
     work, not for keeping the build cache: directories older than half a day
     are pruned at the next prepare, so a nearly-full machine gets the disk
     back without anyone remembering. Anything under `.agent/` beyond what
     prepare writes counts as work too;
  2. empties the slot. The slot is first renamed to `.trash/<slot>-<random>`
     (a rename never follows a symlink at the last component), and
     everything after that happens on the renamed path, so a worker in
     another slot cannot redirect the delete by swapping the slot for a
     symlink. `.archive`, `.mirrors`, `.cache` and `.trash` must be real
     directories inside the root, or prepare refuses;
  3. fetches the mirror of each repository the job needs, and clones from it
     (`git clone --reference`), so a clone takes seconds;
  4. leaves build output where cargo puts it: the worktree's own `target/`. A job's tree is
     re-cloned at every prepare and archived without its build output, so the output dies with the
     tree; what is shared between slots and machines is the *compiled crates*, through kache (a rustc
     wrapper). A per-slot `CARGO_TARGET_DIR` outside the slot looked like a cache but was nobody's to
     prune: 450 GB of them on evo on 2026-12-04, and a shared one only serialises builds and thrashs
     between branches;
  5. copies the configuration's `rules/facts/shared/` into
     `<slot>/.agent/facts/` (read-only) and writes the slot's agent
     instructions file (`AGENTS.md`, read by both worker kinds: Claude Code
     takes it as its project instructions and pi reads it too) pointing to it,
     so a worker on any machine knows the cluster without asking, and names
     the repositories checked out in the slot with their directories. What
     only one job needs goes into the lead's brief instead.
- **Command.** `agentd prepare <slot> --repos a/b,c/d [--facts <dir>] [--job <id>]`
  does the file work on the slot's machine and prints the result as JSON
  (clones with SHAs, facts directory or null, `CARGO_TARGET_DIR`). It
  refuses a slot that is not one directory name directly under
  `~/projects/workers/` (and a symlinked slot) before deleting anything.
  Empty or absent `rules/facts/shared/` makes no `.agent/facts/`; `AGENTS.md`
  then says there are none.
- **Only the lead's repositories are cloned.** A request names repositories;
  the dispatcher refuses one that is not the lead's, except the lead's
  upstream, which may be cloned to read.
- **Loop guard.** Leads and workers allow each other to wake them, so every
  send states its mentions explicitly (`m.mentions`, never inferred from a
  reply), and the program and the runner keep a wake budget per sender.

### The Matrix server

The project runs its own homeserver, **on the superagent's machine**.

- **Why its own.** The dispatcher creates, reuses and disables slot accounts
  through the server's admin API, with no sign-up flow and no rate limits
  meant for people. Rooms, members, retention and backup are the owner's.
  The agents' conversations stay on the owner's disk.
- **Why on the superagent's machine.** If that machine is down, nothing
  works anyway; a server elsewhere adds no availability, only a second
  thing to watch. On the same machine the superagent, the leads and the
  dispatcher reach it without the network, and the admin API is reachable
  from that machine only.
- **Closed.** Federation is off. It listens only inside the Tailscale
  network (`tailscale serve` gives it an HTTPS name); the owner's phone and
  the workers on other machines reach it through Tailscale.
- **No end-to-end encryption.** The path is encrypted by Tailscale, the disk
  by the operating system, and the server is the owner's, so there is no
  one to encrypt against. Without E2EE there are no devices to verify and
  no keys to back up; who may wake an agent is checked by Matrix user id.
- **Backed up** with the memories: the server's database is the full record
  of every conversation.
- **The machine must stay up**: no sleep, automatic restart after power or
  network loss. A desk workstation is better than a laptop for this.
- **Server software.** It must serve **simplified sliding sync
  (MSC4186)**: Koushi, the owner's client, syncs only that way. First
  choice: **Tuwunel**, a light Rust homeserver of the conduwuit line, one
  binary with an embedded database, no Docker, no database server. It
  serves MSC4186 (sync v5; its compliance table, checked 2026-12-01,
  scores it 85/88, without `expanded_timeline`), and its sliding-sync bugs
  are being fixed actively. It publishes no macOS binaries yet (its issue
  #622), so on a Mac it is built from source. Setting it up starts with that
  build and a day of Koushi against it (the room list, threads, mentions,
  unread counts) and of the appservice (pushes, joins, the time from a
  mention to a run). Synapse, which serves MSC4186 natively, is the
  fallback.

### How agents reach Matrix

With the project's own server and no E2EE, agents do not need a client like
Koushi. They talk to the server directly.

- **The superagent and the leads are an appservice.** Together they own the
  namespace of the agents (`@superagent`, `@lead-*`, `@*-w*`) on the server. The
  server **pushes** every event in their rooms to the program over HTTP, on the
  same machine, as soon as it stores it: no polling. If the program is down,
  the server keeps the events and sends them again when it is back; the
  program handles each transaction once (by its id, persisted) and keeps the
  mentions it accepted in a log on disk, so a restart loses nothing and replays
  nothing. The program decides what is a mention (`m.mentions.user_ids` names
  the agent; a reply never counts), who may wake whom, and the wake budget,
  before anything reaches a model. Sends set `m.mentions` explicitly. Rooms the
  program creates have no encryption.
  *Implementation note:* the superagent and each lead are separate programs
  (own memory, own lanes), and the server pushes to one URL per registration, so
  the namespace is split over one registration per program: the superagent's
  (`@superagent` and the worker slot accounts, since it places workers) and one
  per lead (`@lead-<name>`). The code is the same appservice class; the
  registration files are in `deploy/matrix/`.
- **Who may wake whom** is checked on the sender of every pushed event: the
  superagent hears the owner and the leads; a lead hears the owner, the
  superagent, other leads, its configured `askers` and, in its work room only,
  workers; anyone else, and any user of another server, is dropped and logged.
  A lead's work room is its own (`work_room` in its file, `#sir-<lead>`), so a
  worker is heard only by its lead. In `#sir` the superagent takes a lead's
  message that mentions it as data on a thread lane (a result, a question; a
  worker request is read first and goes to the dispatch lane), never as an
  instruction. An upstream request mentions the upstream lead, not the
  superagent. A message may open with the mentioned ids (the appservice writes
  them into the body); the program reads its `dispatch-input:` and
  `lead-input:` header behind them.
- **The superagent's work room.** `matrix_send` of the superagent has room
  `work`: the project's `[matrix] work_room`, else the room of the lead named
  (`lead`), else the work room of the only lead that has one. With several
  leads and no project room, `lead` must be named. It posts into a job's thread
  with `thread`, to instruct or ask the job's worker; the superagent also hears
  mentions in the leads' work rooms.
- **Less chatter, by program rules.** Models do not stay quiet when asked to;
  these rules do not depend on them. (1) A message that mentions a colleague (the
  superagent, a lead, a worker) states what the colleague must do, `needs`:
  `action`, `answer` or `none`; `none` posts the message with the colleague's
  mention taken off, so it wakes nobody, and a mention without `needs` is
  refused. The owner's mention is always kept. (2) An acknowledgement, a thanks
  or a "noted" (a short message with no question, number, link or request) is
  not sent to a colleague, and one that arrives from a colleague makes no run.
  (3) A message identical to one the agent sent into the same room and thread
  in the last 30 minutes is not sent. (4) The superagent makes no run for a
  lead's reply in the owner's thread, but a lead's **report** — a top-level
  message in the owner's room that mentions the owner — is woken for it once,
  not to repeat it but to check it (below). (5) A lead makes no run for the
  superagent's answer "started" to a worker request: the program records it in
  the ledger. (6) The program's own sentence for an unanswered question (and
  the "I cannot answer today" one) mentions the owner only, never a colleague.
  Messages that make no run are kept in the thread's log and their events are
  marked handled.
- **Where a message belongs.** An answer to the item that woke the run goes where that item was; a message that
  continues a thread's topic (a result for something asked there) passes that thread's id even when another item woke
  the run. The placement is a rule, not a hard check: both people and models misjudge it, and a wrong thread is worse
  in one direction than the other (a top-level message is never lost inside a thread).
- **Several messages in one run.** The owner may write several replies before the run starts; the run owes each
  its own message, in order, naming the message it answers when the subjects differ. Topics are not merged into one
  answer, and a thread that carries several topics is answered message by message.
- **Where an answer goes.** A message the owner wrote in a **thread** gets its answer in that thread; a top-level
  message gets a top-level answer (the owner reads #sir as a timeline). An answer never opens a thread for a question
  asked at the top level.
- **What reaches the owner.** `#sir` carries the answer to an owner instruction, a decision or a question the owner
  must answer, and a blocker. A routine result of a lead's own initiative (a PR merged, a red CI fixed, a review
  passed) is not posted there: it stays in the lead's work room and the daily digest, and the owner asks for it when
  they want it. The superagent's check of a lead's report follows the same rule.
- **The superagent checks a lead's report.** The transport delivers a lead's
  top-level report to the owner to the superagent even though the superagent is
  not mentioned (the program's rule, not the sender's). The superagent then
  compares the report with the worker's answer (`worker_tail`) and the lead's
  step (`task_query leads`) — the commit hash, what was actually done, a
  failure reported as success, whether the owner was told — and, when something
  is wrong or missing, says exactly what to fix to the lead, once. When it is
  right it says nothing: the report itself reached the owner, and a second
  confirmation is chatter. This is where a mistake by a lead or a worker is
  caught before the owner acts on it; it costs the superagent one run per
  report (about two model calls).
- **DMs** are found by membership, not by the `is_direct` flag: a room whose
  joined members are exactly the owner and this agent. The transport asks the
  server for the members (cached per room, forgotten at a member event of the
  room). An owner message there wakes the agent with or without a mention, and
  the agent answers in the DM (for the superagent, room `owner` of `matrix_send`
  is the DM it was woken in, and room `sir` the shared room). Anyone else in a
  room of two (an agent, say) is dropped and logged, and an invite with
  `is_direct` is accepted from the owner only; an agent never opens a DM to
  another. A lead records the request as an owner instruction in its own memory
  and plans it in its own ledger (the run is nudged until it does), which the
  superagent reads with the leads' ledgers.
  The wake budget counts accepted wakes per sender in a sliding window
  (default 20 in 10 minutes; the owner is never counted) so a looping agent
  cannot keep waking another. A busy lead can exceed it with legitimate traffic
  (requests, answers, reports), and a dropped wake is only logged: raise
  `[matrix.appservice] wake_max` when a lead's worker requests disappear, and
  remember that a dropped message is not replayed.
- **Accounts come with the namespace.** The appservice acts as any user in
  its namespace, so slot accounts need no passwords and no sign-up flow. When a
  worker is dispatched, the dispatcher (which holds the superagent's
  `as_token` for this, and nothing of the superagent's model) does, with the
  superagent's registration: register the slot user if it is missing; take it
  out of every room but the job's (a reused slot leaves the previous lead's
  room); invite it to the lead's work room as the superagent and join it;
  log it in with `m.login.application_service` for the access token the
  runner will hold; open the job thread (above). A repeated dispatch makes a new
  token and leaves the old ones to the server's own cleanup. The token is
  written into the runner's config only (below).
- **The runner's config** is one JSON document the dispatcher builds and hands to `agentd
  prepare --runner-config-stdin` on its standard input: the homeserver URL, the slot's user id and token,
  the job's room and thread root, the lead (whom every answer mentions), the
  allowed senders (the lead and the superagent) and the wake budget. It is never
  written to a file by the dispatcher and never in an argument (a command line is
  visible to other users and logged); `agentd` checks it and writes
  `<slot>/.agent/runner.json` with mode 0600. Because it travels on standard input it
  reaches a machine over SSH as well (the forced command `agentd serve-ssh` passes
  its input on), so there is no `runner_remote_machine` refusal any more.
- **Workers run headless, under a runner that reports for them.** A worker
  in an interactive terminal answers on its screen; it reaches Matrix only
  if it remembers to call a send tool, and "finished, but only said so in
  the terminal" or "asked a question on screen and stopped" leaves the lead
  waiting with nobody holding the ball. So reporting is not left to the
  model, as the ledger is not:
  - `agentd` starts the **worker runner** in the slot; the runner starts
    the CLI headless as a child process and keeps its session: Claude Code
    with `claude -p --input-format stream-json --output-format stream-json`,
    Codex with `codex exec --json` (and `resume`), pi in its RPC mode. The
    runner runs the `claude` command itself, not an SDK inside our program,
    so Claude Code stays the owner's own app under the owner's
    subscription.
  - **In:** the runner long-polls the server's sync with the slot's token
    (the classic `/sync`, filtered to the job's room: every server serves
    it, and it returns as soon as an event arrives). A message in the job
    thread that mentions the slot and comes from an allowed sender becomes
    the CLI's next user turn. One that arrives mid-turn is queued for the
    next turn.
  - **Out:** at the end of **every turn**, the runner posts the CLI's final
    answer to the job thread, mentioning the lead. The worker may also send
    on its own (a tool for progress or questions), but nothing depends on it
    remembering.
  - **Failures are reported, not lost:** if the CLI exits, crashes, hits a
    timeout or stops on a permission it was not given, the runner posts
    that to the thread, and the ball goes back to the lead. A turn has a
    timeout of thirty minutes unless the kind sets
    `--turn-timeout-seconds` (the reference kinds set sixty); a turn past
    it is cut, the runner posts why, and the lead replaces the worker.
  - **A worker that answered releases its slot.** After a turn's answer it waits five minutes for a follow-up in the job
    thread; no message, and it stops itself (`the turn ended and no message came within five minutes; the worker is
    released`). The agentd session ends, the dispatcher's next list reconciles the record as ended, and the slot is free
    — capacity is not counted against a worker that is only history. A follow-up after that is a new worker request.
  - **No prompts:** a headless CLI has no one to answer a permission
    question, so each kind sets its permissions up front (permission mode,
    allowed tools). The reference kinds for Claude Code run with
    `--permission-mode bypassPermissions` ("yolo"): the worker needs `gh`,
    `cargo`, `npm` and the rest without a denied-tool detour, so the slot is
    its **working directory, not a sandbox** — it can run any command on its
    machine. A stricter kind uses `acceptEdits` with an explicit
    `--allowed-tools` list and pays for it with refusals (the runner reports
    them, and a compound command is refused as a whole). The choice is the
    owner's, per kind.
  - **Everything is logged:** the full stream (turns, tool calls, results)
    goes to the slot's log, which `agentd tail` shows.
- **Koushi is the owner's client only.** Nothing in the framework depends on
  it. Its agent features (the IPC, wake feeds, channel adapters) are no
  longer on the swarm's path.
- **To measure:** the time from a mention to the start of a run, logged by
  the program (a `mention-to-run: <n> ms` line in the run's log), so the push
  path is checked with numbers. The check list for the server and the
  appservice, to be run by hand, is `deploy/matrix/CHECK.md`.

### Rooms

| Room | What happens |
| --- | --- |
| `#sir` | the shared room of the owner, the superagent and every lead: requests, worker and upstream requests, results, scheduled reports; one thread per topic; agents react only when mentioned |
| `#sir-<lead>` | one per lead: one thread per job, the lead and the job's worker; the superagent is a member |
| DM | the owner and one agent (a lead or the superagent): the owner's direct requests; every owner message wakes the agent, no mention needed |

The owner can read the work rooms to follow a job.

## Security

The trust model is the current one, on purpose.

- **One person.** The owner is the only person with an account on the
  project's server who may instruct an agent; the program and the worker
  runner drop events from any sender not on their lists.
- **A closed Matrix server.** The project's own homeserver, on the
  superagent's machine, reachable only through Tailscale, without
  federation; no E2EE (see [The Matrix server](#the-matrix-server)).
- **Agents act with the owner's rights** on the owner's machines, as today.
  There are no containers. The remaining risk is unchanged: text from GitHub
  (issues, PRs) can try to steer an agent.
- **GitHub access is the owner's.** Every program runs `gh` with the owner's
  token. What each role may read and write is enforced by its tools in the
  program, not by separate tokens per role; that would be more to manage than
  it protects in a one-person setup.
- **Smaller than today in three places.** The superagent and the leads have no
  shell; only the dispatcher holds keys to `agentd`, only for `agentd`, and
  only the superagent may call it; a lead's workers work only in its own
  repositories.
- **Leads have full authority in their own repositories**, nowhere else.
- **Merges follow the repository's rules.** A lead merges only its own
  repositories; what a merge requires is the repository's branch protection
  and contribution rules, enforced by GitHub where they are configured.
- **Memory is reviewable.** It is plain text in git; the owner can read and
  revert it. Rules are never written by agents.

If other people join later, this is the first thing to revisit; the v1
archive has the options (containers, credential proxies, merge broker).

## Phases

Koushi goes first (decided 2026-11-29): its own superagent can build and try
the pieces it depends on, and a failed trial would hurt less than in
tensor4all, which is busy. sparse-ir and everything else keep running on the
current orchestrator until their own move.

1. **Superagent and one lead, no workers.** On the MacBook Pro that runs
   the current orchestrator: the harness, the Koushi configuration and
   memories, Koushi's current patrols, `lead-koushi`, and talking to the
   owner in `#sir`, with the task ledgers, the stall check, a reviewer
   subagent and the lead's merges complete from the start.
   No workers yet. For a week it runs beside the current jobs and only
   reports; when the two agree, the current Koushi jobs are paused.
2. **Workers on the same Mac.** The dispatcher with per-lead limits,
   `agentd` (tmux wrapper), one Claude Code worker kind run headless by the
   worker runner, slot accounts through the appservice, the lead's
   `worker_request`, jobs as threads in `#sir-koushi`.
   No SSH yet.
   The lead role is complete: `worker_request` (the request event to the superagent, the answer back, the dispatcher's
   per-lead limits) and `worker_request_cancel`, and `pr_merge` (own repositories only, then `gh pr merge` with the
   repository's own method, behind the program's merge gate: no `xreview:requested` left, a review at the current head,
   never an outside contributor's first PR). GitHub's rules decide; a refusal comes back as it is.
3. **Workers on other machines.** `agentd` over SSH with the restricted key.
   Which machines is decided here.

What the swarm needs from the Matrix server, not from Koushi:

- Phase 1: the project's server with simplified sliding sync (for the
  owner's Koushi) and appservice support; the superagent and leads as an
  appservice. Until the server is up, the first implementation's Koushi
  long-poll (`wait_for_mentions`) keeps working.
- Phase 2: the worker runner for Claude Code (headless, stream-json).
- Later: the runner for Codex and pi.

Koushi's agent issues (#2109, #2125, #2126, #2130–#2132, #2154–#2160) are not
needed by the swarm any more; whether to keep them for Koushi's own sake is
Koushi's decision.

## Open decisions

1. ~~**Harness base**~~ — decided: pi's libraries, TypeScript.
2. **Run transcripts:** keep `runs/*.jsonl` forever (a few GB a year), or a
   limited time.
3. **Weekly curation:** the superagent updates `MEMORY.md` and the monthly
   summary itself, or proposes and the owner confirms.
4. ~~**The superagent on GitHub**~~ — decided: comments and labels only; it
   owns no repositories.
5. **Stall thresholds:** the defaults per kind (CI red, PR ready to merge,
   review, worker silent), and whether a plan can override them.
6. **Subagent reviews on GitHub:** a reviewer posts its review on the PR
   itself (with the AI provenance line), or only reports in Matrix and the
   superagent decides what to post.
7. **Names** of the framework, the harness and the daemon.
8. **Koushi's agent issues:** the swarm no longer needs any of them; close
   them, or keep them for Koushi's own sake.
9. **Leads' model and cost:** which model leads use, and how many leads a
   project can afford.
10. ~~**Leads on GitHub**~~ — decided: full authority on their own
    repositories; merges follow each repository's own rules (see
    [Merging](#merging)).
11. **Leads talking to leads:** a request upstream as a mention in `#sir`
    (proposed), or always as an issue on the upstream repository.

## References

- OpenClaw memory: <https://docs.openclaw.ai/concepts/memory>
- Hermes Agent memory: <https://hermes-agent.nousresearch.com/docs/user-guide/features/memory>
- Letta agent memory: <https://docs.letta.com/guides/agents/architectures/memgpt>
- Beads: <https://github.com/steveyegge/beads>
- Koushi agent accounts, umbrella issue: <https://github.com/shinaoka/koushi-matrix/issues/2140>

**Decided in implementation** (review of the ledger v2).

- `owner_confirm(step, event_id)` is the only way an `owner_confirms` step is done. The thread of an owner message is
  the one in `instructions.jsonl`; a message in another thread counts only if its text names the step id.
- A step without a kind (a migrated phase-1 step) is given one with `task_update kind=...`, once; it is validated like a
  new step (the kind exists, allows the step's `done_when`, fits the handle it already has). Then it can have a handle
  and is observed like any other.
- A stored `waiting`, `parked` or `needs_owner` is overridden by the PR when its CI is red or changes are requested: the
  author holds the ball, and the stall check reports `ci_red` or `changes_requested`.
- `workerAlive` is live for the superagent: it reads `worker_list` (the dispatcher's table; a worker that is not listed or
  is not `running` is gone), at most once per ten seconds. **It is live for a lead too, from the program, not from the
  runner's post**: the lead's program (`--dispatcher-dir`) asks the dispatcher's `lead_workers` as its own caller
  `lead-<lead>` (a `[caller.lead-<lead>]` with no `may_start`, next to the `[lead.<lead>]`; own secret). The dispatcher
  reconciles with `agentd` and answers with the workers whose record names that lead, whoever started them, and nothing
  of another lead's. A step whose `handle.worker` is not `running` there has the ball with its owner, and the lead's
  stall check reports `worker_gone` and wakes it. A killed runner (no post) is found this way at the next ten-minute check.
  `LeadOptions.workers` (the table) or `LeadOptions.workerAlive` (the answer) is the hook.
- An upstream request's asker is the sender: a lead's own `account_id` gives `lead:<id>`, anyone else is recorded by
  Matrix id. `owner_confirms`, `gate` and `children_done` are refused as a request's completion.
