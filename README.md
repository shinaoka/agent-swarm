# Agent swarm

Status: phase 1 (the superagent alone, no workers) is implemented; phases 2 and 3 are not. Design:
[docs/design.md](docs/design.md). The earlier, larger design is kept in
[docs/archive/v1/](docs/archive/v1/design.md).

One **superagent** runs a project for its owner. You talk to it in a Matrix
room. **Leads** are responsible for groups of repositories: each keeps its
own long-term memory and task ledger, takes upstream as given, and has
**workers** (Claude Code, Codex, pi, ...) do the work. Only the superagent
starts workers, through the **dispatcher**, a program that enforces the
rules. A program keeps every task in a ledger and always knows who has the
ball. Scheduled patrols wake agents only when something changed.

## What it looks like

- You write in `#sir`: "koushi: the CI on macOS is red since yesterday.
  Find out why." The superagent answers within seconds that the Koushi lead
  has it. The lead reads the CI logs, has a worker fix it, has the fix
  reviewed, merges it, and the superagent reports the cause and the merged
  fix.
- Every ten minutes a script checks the repositories. When something changed,
  the superagent reads the difference and tells you what matters; when
  nothing changed, no model is called.
- You can keep writing while it works. The same run picks up your new
  messages; other threads and the patrols are not held up.
- You can follow each job in the lead's work room (`#sir-koushi`), one thread per job.
- Ask "what is stuck?" any time: the ledgers know every open step and who has the ball.

## The pieces

| | What it is |
| --- | --- |
| superagent | a small harness of our own on an LLM API; plans, delegates, reports; no shell |
| leads | the same harness in a lead role: own memory and ledger, read code, ask for workers; no shell |
| dispatcher | a small program, the only holder of `agentd` keys; checks who may start what |
| `agentd` | a minimal daemon that keeps CLI agents running in terminals; reached over SSH |
| workers | ordinary CLI agents, each with its own Matrix account on the project's server |
| Matrix server | the project's own Tuwunel on the superagent's machine (`deploy/matrix/`); the superagent and the leads are its application services |
| Koushi | the owner's client; until the server is up, also the agents' long-poll feed |
| project configuration | a private git repository: purpose, rules, schedules, machines |
| memory | a local git repository written by the superagent, kept forever |

Koushi is the first project; its current superagent is building the rest.
Others move after it runs well. The lead role (which replaced the advisor), the dispatcher and `agentd` are implemented (below); a lead's
`worker_request` and the superagent's dispatch lane (below) are built, and so is `pr_merge` (own repository, then GitHub's rules decide).

## Phase 1: running it

One TypeScript package, built on pi's libraries (`@mariozechner/pi-ai`, `@mariozechner/pi-agent-core`) as
ordinary dependencies. Node 22.13 or newer (it uses the built-in `node:sqlite`).

```bash
npm install
npm run build
npm test            # fast: LLM, Matrix and GitHub are mocked
npm run typecheck
```

### A model pi-ai does not know

Add `[models.custom]` to `project.toml` (see `examples/config/project.toml`: `provider`, `model`, `api`,
`base_url`, `api_key_env`, `context_window`, `max_tokens`, `reasoning`, optional `input` and `[models.custom.cost]`)
and set `models.superagent` to `provider/model` (it defaults to that when omitted). The key is read from the
environment variable `api_key_env` names. A missing field, an unset variable, or an `api` that is not a registered
pi-ai transport is an error at start. pi's own `~/.pi/agent/models.json` is never read.

### Try it against the example configuration

`examples/config/` is a skeleton with placeholder values. Copy it, edit `project.toml`
(the model, the Matrix ids, the repositories), and give the program an API key for the model's provider:

```bash
cp -R examples/config /tmp/demo-config && cp -R examples/memory /tmp/demo-memory
export ANTHROPIC_API_KEY=...            # or the key of whichever provider `models.superagent` names

# What did it find in the configuration?
npm start -- --config /tmp/demo-config --memory /tmp/demo-memory --check

# Talk to it on the terminal, without Koushi (one line = one message from the owner;
# `@c1 text` writes into the thread whose root is $c1; replies are printed):
npm start -- --config /tmp/demo-config --memory /tmp/demo-memory --matrix console

# With Matrix through Koushi (the default): needs the Koushi command-line client (`koushi`) on PATH, signed in as the superagent's account
npm start -- --config /tmp/demo-config --memory /tmp/demo-memory

# With Matrix as an application service of the project's own server (set it up with deploy/matrix/README.md):
# `[matrix] backend = "appservice"` in project.toml, or --matrix appservice; AS_TOKEN and HS_TOKEN in the environment
npm start -- --config /tmp/demo-config --memory /tmp/demo-memory --matrix appservice
```

### The appservice

`src/matrix/appservice.ts` implements the Matrix port against the project's own homeserver, selected by `matrix.backend`
(the Koushi long-poll stays the default and keeps working behind the same port). The server pushes transactions to a
small HTTP server of this program on localhost (`PUT /_matrix/app/v1/transactions/{txnId}`, checked with the `hs_token`,
handled once per transaction id, persisted under `<state>/appservice/` so a restart replays nothing twice and loses
nothing). A message wakes the agent only if its `m.mentions.user_ids` names it (never inferred from a reply), and only
if the sender is on the agent's list and within its wake budget; all of that is decided in `src/matrix/wake.ts` before
anything reaches a model. It sends with the `as_token` and `user_id=`, as itself or as any user of its namespace, always
with explicit `m.mentions`. Rooms it creates have no encryption. Each run's log in the memory has a
`mention-to-run: <n> ms` line: the time from the push to the start of the run. One registration per resident program
(the superagent's, and one per lead); see `deploy/matrix/` for the server, the registration files and `CHECK.md`, the
checklist to run by hand against the real server.

### Starting a lead

A lead is the same program started with another role: responsible for one group of repositories, with its own memory
and its own task ledger. Its tools are `matrix_read`; `matrix_send` (a reply in the thread it was woken in, or with `report: true` a new message in `#sir`: a lead posts its results itself); `repo_read`,
`pr_read` (diff, review comments and threads) and `ci_logs` on its repositories and its upstream; `gh` (read on its repositories and its upstream; write on its own
repositories only: comment, label, create/edit/close issues and PRs, tags, releases; never merge, review or delete); `task_*` and `memory_*` on its own ledger and memory; `scratch_*`;
`config_read`; `subagent_start`; `worker_request`; `pr_merge`; `upstream_request` (a request in `#sir` that wakes the upstream lead, whose program adds a step "requested by ..." to the upstream lead's own ledger, and a linked
`waiting` step in its own ledger). No shell, and no `worker_spawn`: only the superagent
starts workers. `worker_request` (kind, repo, step, priority 1 to 9, brief) posts in `#sir` mentioning the superagent and records an event on the lead's own ledger. `pr_merge` merges a PR of its own repositories with the repository's own method; GitHub's rules decide and a refusal comes back with its reason.
Describe the lead in `leads/<name>.toml` (see `examples/config/leads/lead-a.toml`: `name`, `repos`, `upstream`, `model`,
and optionally `askers` and `account_id`) and start it:

```bash
npm start -- --config /tmp/demo-config --role lead --lead lead-a
```

Two scopes: **read `repos` and `upstream`, write `repos` only** (readers and the lead's subagents see both; `gh` writes and `pr_merge` stay on `repos`). `repos` must be repositories of the project; `upstream` is
read-only: every write and merge is refused with the reason. A repository named in neither is
refused for every tool, with a different reason. `--role advisor` no longer exists: an advisor's file `advisors/<name>.toml` becomes
`leads/<name>.toml` (drop `area`, add `upstream` if needed), and the first line `advisor-input:` becomes `lead-input:`.

Its memory is `<project>-lead-<name>/` next to the configuration directory (`--memory <dir>` overrides it), a local git
repository with the superagent memory's layout and a `.lead` marker file; its cursors are in
`~/.local/state/agent-swarm/<project>-lead-<name>/`. It refuses to start on the superagent's memory: a directory equal to
`--superagent-memory <dir>` or to `<project>-memory` next to the configuration, or any non-empty directory without its own
marker (another lead's too). It is woken by a mention in `#sir` from the owner or the `askers` (the superagent, other leads and its own
workers; anyone else is not answered; Koushi's wake filter is the hard boundary, this list the soft one), **and by the
program when its work can move**: its own ten-minute check wakes it for a step that became `ready` and for what is
stalled, and `wakeForWorker`, `wakeForPatrol` and `wakeForStep` (three entry points, in `src/lead.ts`; the step reasons share `wakeForStep`, and all ready work shares one lane) wake it for a
worker that finished or died, a patrol change, and a step whose ball came back, whose worker request was answered or
that got a GitHub event. The last three are wired but nothing calls them yet (the worker and GitHub plumbing of items 2 and 3). Every open issue and
every red CI on a default branch of its repositories is its work: the ten-minute check lists those that no ledger step names (at most every thirty minutes, an item once a day) and wakes it with them. No plan needs the owner's approval.

It learns from messages on the same lane. A message whose first line is `lead-input: debrief <job>` (a worker's report),
`lead-input: patrol-diff <gate>` (the difference a gate found) `lead-input: worker-event <finished|died> <worker>` is recorded in its memory, and `lead-input: upstream-request` (another lead's request; the body is one JSON line) is entered by its program as a step in its own ledger, once, when the repository is one of its own; any other message is a
question or report and is answered in its thread.

### Worker requests and the dispatch lane

The superagent answers leads' worker requests in a lane of its own (`job:dispatch`), apart from the owner's threads. One run takes
every pending request, orders them by priority then age, reads `machines.toml` (optional, in the configuration directory; see
`examples/config/machines.toml`: each machine's kinds and its slots, `<host>-wN`) and the workers running (`worker_list` shows the busy slots),
**chooses the machine and the slot itself**, calls the dispatcher with `worker_spawn` (kind, slot, `lead`, `repos`), and answers each
lead in `#sir` with the worker's name, or a reason and when it will look again. The dispatcher makes no choice: it refuses a slot that is
busy, unknown, or on a machine that does not match the kind (each with its own reason), never falls back to another slot, and
refuses any repository that is not the lead's. The spawn gate enforces the allow-list; preparing the slot (clones, mirrors, facts) is part B (#8), so nothing is cloned yet. The stall check reports a request unanswered for ten
minutes or past its stated wait. `Daemon.workerEnded()` is the entry point for waking the lane when a worker ends; nothing calls it yet, so after a wait the stall tick is the only wake. In `dispatch.toml`, `[lead.<name>]` gives
`repos` (the repositories that may be cloned for the lead's workers) and optionally `upstream` (cloned for reading only), `room` and `user` (the worker is invited to
the lead's room and the lead may wake it). There is no working-directory rule: a worker's directory is its slot's,
`~/projects/workers/<slot>/`. The dispatcher learns which slots exist from the `slots` of the `[kind.*]` blocks (the account's local part
is the slot's name). There are no per-lead quotas.

### Running the dispatcher

The dispatcher is a separate process: the only one that holds the SSH keys to `agentd` and the credential for Koushi's
owner surface. The superagent calls it over a local socket; it checks every request against `dispatch.toml` (see
`examples/config/dispatch.toml`: `[caller.<name>]` with `may_start`, `max_concurrent`, `needs_owner`, plus the
`[kind.*]` and `[machine.*]` it refers to) and refuses to start on a file that is wrong.

```bash
npm start -- --dispatcher --config /path/to/config --check          # validate dispatch.toml
npm start -- --dispatcher --config /path/to/config                   # run it (state: ~/.local/state/agent-swarm/dispatcher)
npm start -- --config /path/to/config --memory ... --dispatcher-dir ~/.local/state/agent-swarm/dispatcher   # the superagent
npm start -- --dispatcher --config /path/to/config --approve advisor:koushi   # the owner's yes for one needs_owner spawn
```

Where its secrets live:

| | where | who reads it |
| --- | --- | --- |
| SSH keys to `agentd` | `[machine.<m>] key` in `dispatch.toml`; `authorized_keys` on the machine restricts it to `command="agentd serve-ssh"` | the dispatcher |
| Koushi delegate credential | `delegate.json` and `delegate.secret` in Koushi's `owner_dir` (`[koushi] owner_dir`); the owner creates it in Koushi's settings | the dispatcher |
| a caller's secret | `<state>/callers/<caller>.secret`, made by the dispatcher (`0600`, directory `0700`) | that caller; `--dispatcher-dir` makes the superagent read `superagent.secret` |
| approval tokens | `<state>/approvals/` (hashes only) | the dispatcher; the owner makes one with `--approve` |
| `dispatch.jsonl`, `workers.json` | `<state>/` | the owner |

A caller is identified by its secret. Node cannot read the peer's user id from a Unix socket, so two programs run by the
same OS user are separated by these files alone; to separate them by the OS, run the dispatcher as its own user and give the
superagent only its own secret file. A process that is not the dispatcher cannot even construct the Koushi client or the
`agentd` client (`src/dispatcher/process.ts`), and the superagent's command line loads the code that uses the keys only
under `--dispatcher`.

`worker_spawn` asks Koushi for a profile (`profile/create`: the kind's template, senders and rooms, on a free slot of its
pool), then starts the agent through `agentd`. If the second half fails the first is revoked; a profile no worker owns is
revoked at the next spawn and at start. Every request, granted or refused, is a line of `dispatch.jsonl` (caller, request,
the arguments that are safe to record, outcome, reason); text typed into a worker is recorded as its length and no secret is
recorded. `agentd list --json` (an array of `{name, kind, state}`) is what the dispatcher needs of `agentd`.

State that is not memory (cursors, scheduler bookkeeping, scratch directories) goes to
`~/.local/state/agent-swarm/<project>/`, or to `--state <dir>`. `--reindex` rebuilds the memory's full-text index.

**Budgets.** `[budget]` in `project.toml` holds the limits, and they apply **per agent**: the superagent and each lead
count their own `daily_cost` (USD, UTC day) and subagents per thread per day, so a lead that spends its day does not stop
the others. `[budget.lead.<name>]` (the file name of `leads/<name>.toml`) may set `daily_cost`,
`subagents_per_thread_per_day`, `tool_calls_per_message` and `tool_seconds_per_message` for that lead; an absent field
falls back to the `[budget]` value. `[budget] project_daily_cost` caps the sum over every agent: when it is reached no
agent starts a new model run, the owner is told once, and the day rolls over at UTC midnight. Without it there is no
project ceiling. A refusal names the budget it hit ("this agent's daily cost ceiling (20)" or "the project's daily cost
ceiling (60)"). Each agent publishes its day's cost to `<project state>/spend/<agent>.json` so the sum can be formed:
the superagent and every lead must use the same `--project-state <dir>` (default
`~/.local/state/agent-swarm/<project>`); without a shared directory an agent counts only itself.

In `console` mode the GitHub tools and gates call the `gh` command-line client, so use a repository you can read,
or remove the schedule files from the copy.

`github-patrol` marks each PR and issue author `member` or `external`. That is a list you keep, `[github] members =
[...]` in `project.toml` (logins, case-insensitive); it is not GitHub's author association, which `gh` no longer
offers and which does not exist for repositories owned by a user. With no list, the repository owner
(`gh api repos/<repo> --jq .owner.login`, read once per repository per patrol) is the only member.

To keep it running: `deploy/superagent.plist` (launchd) or `deploy/superagent.service` (systemd). They only
restart the program; every scheduled job is in the program's own scheduler.

### Installing `agentd` on a worker machine

`agentd` keeps CLI agents running in tmux sessions on its own socket (`tmux -L agentd`, its own config; your `~/.tmux.conf`
is not read) and does nothing else. It needs `tmux` and Node 22.13 or newer.

```bash
npm install && npm run build && npm link          # puts `agentd` on PATH (or run node dist/agentd/cli.js)
mkdir -p ~/.config/agentd && cp examples/agentd/workers.toml ~/.config/agentd/workers.toml
agentd check                                       # validates workers.toml
agentd spawn claude --name job-1 && agentd list && agentd tail job-1 && agentd kill job-1
```

`workers.toml` (`$AGENTD_CONFIG`, default `~/.config/agentd/workers.toml`) maps a kind to `command` (an argv array), an
optional `env` table and an optional `cwd` policy (`~` and `{name}` expand; the directory is created). The kind names must be
the ones in the dispatcher's `dispatch.toml`. Exit codes: 0 done, 1 usage, 2 refused (duplicate name, unknown kind, no such
worker, missing `--cwd`; anything `serve-ssh` will not run), 3 failed (tmux missing, bad `workers.toml`, disk).

For the dispatcher's key, add one line to `authorized_keys` of the account that runs `agentd` on that machine:

```text
command="agentd serve-ssh",restrict ssh-ed25519 AAAA... dispatcher
```

`serve-ssh` runs the one command in `SSH_ORIGINAL_COMMAND`, which must be `spawn`, `list`, `tail`, `send` or `kill` with the
arguments `agentd` accepts, in the single-quoted form the dispatcher writes. It is never given to a shell: `;`, `&`, `|`,
`$`, backticks, redirections, double quotes and newlines outside single quotes are refused with exit 2.

Where things are, in `$AGENTD_STATE` (default `~/.local/state/agentd`): `<name>/log` (everything the terminal printed, raw,
appended live), `<name>/exit` (the exit code, or `killed`), `<name>/meta.json`, and `tmux.conf`. Starting a worker under a
name again replaces its directory. Sessions outlive SSH disconnects and `agentd`; an exited worker stays in `agentd list` as
`exited <code>` (its screen readable with `tail`) until `agentd kill <name>`.

Tests: `npm test` runs `agentd` against a fake tmux (`test/agentd/fake-tmux.ts`) that runs each worker's wrapper with `sh`, so
no test needs `tmux` and none is skipped when it is absent. The real tmux calls (`-t =name:` targets, `list-panes -F`, the
config) are therefore not exercised by the suite; try the commands above once on each machine.

### The task ledger (ledger v2)

Every agent keeps one ledger, `tasks/events.jsonl` in its own memory, append only; the program writes it and the model
reaches it only through `task_*`. **The program stores decisions and derives state.** A step has `id`, `plan`, `title`,
`owner`, `kind`, `handle`, `after`, `done_when`, `artifacts`, `waiting {on, until}`, `parked {reason, review_at}`,
`dropped {reason}`, `parent`, `lane`, `notes` and any `extra` fields. `ready`, `review`, `done` and who holds the ball are
derived from the handles and what the last check saw (`task_query` views `steps` and `ball`); `done` is written only by
the program, with evidence. A worker that no longer runs passes the ball to the step's owner. The program refuses a wait
without `until`, a park without `review_at`, a drop without a reason, and any model's `done`; it reports an
`issue_closed` step whose PR has no closing reference, re-checks a parent when its child is done, and reports a lead's
ready step that has neither a worker nor a worker request.

**Kinds are files.** `kinds/<kind>.toml` in the framework (`pr`, `issue`, `release`, `job`, `gate`, `decision`) and in the
project's configuration directory (`<config>/kinds/`, which wins on a name clash; see `examples/config/kinds/`). A kind
declares the handle's fields (`"string"`, `"integer"`, with `?` for optional), what the program observes through it
(`observe`: `pr`, `issue`, `worker`), what `done_when` may say, and a default. A step whose kind has no file, or a
malformed one, is refused with the reason. `done_when: {type: "children_done"}` makes an umbrella: done when every step
that names it as `parent` is done, in this ledger or in a lead's (`parent: "sa:<id>"`).

The superagent opens each lead's ledger (`<project>-lead-<name>/tasks/events.jsonl`) through `LedgerView`, a class with
no write method, and reads it for umbrellas and `task_query view=leads`. Migrating a phase-1 ledger needs no step: see
"Ledger v2" in `docs/design.md` (the reader accepts both forms; the first write appends a `schema` event).

### The worker channel plugin

`worker-channel` (`dist/channel/cli.js`, built by `npm run build`) is an MCP server that a Claude Code worker starts. It long-polls
the project's Matrix server with the slot's token, delivers messages from the job's lead or the superagent that mention the slot
and are in the job's thread into the running session (Claude Code
[channels](https://code.claude.com/docs/en/channels-reference): the `claude/channel` capability and
`notifications/claude/channel`), and gives the worker two tools, `matrix_send` (into the thread; `mentions` is a required
argument) and `matrix_read`. Events from anyone else are dropped, and each sender may wake the worker at most `wake_budget.max`
times per `wake_budget.window_seconds`; further wakes are dropped and logged to stderr (`matrix_read` still shows them).

Its configuration is one JSON file, written when the slot is prepared (it holds the slot's token, so make it readable by the slot's
account only): see `examples/channel/worker-channel.json`, placeholders only. In the slot's directory, `.mcp.json` names the
server `matrix` (the name becomes the `source` of the channel tag):

```json
{ "mcpServers": { "matrix": { "command": "node", "args": ["/path/to/agent-swarm/dist/channel/cli.js", "/path/to/slot/.agent/channel.json"] } } }
```

and the worker is started interactively with

```bash
claude --dangerously-load-development-channels server:matrix
```

(Custom channels are not on Anthropic's allowlist during the research preview; the flag skips only that, shows a confirmation
once at start, and is ignored with `-p`, so the worker must be an interactive session, which `agentd` provides. Team and
Enterprise organizations must also enable channels. The first start in a directory asks to approve the `.mcp.json` server.)
It uses the classic `/sync` with a filter limited to the job's room rather than sliding sync: every homeserver serves it with the same long-poll behaviour, and the filter keeps the response to one room.

### Where things are

| | |
| --- | --- |
| `src/daemon.ts` | the resident program: Matrix feed, scheduler, ledger checks, lanes |
| `src/lanes.ts`, `src/session.ts`, `src/run.ts` | one run per lane; context assembly; the agent loop with budget, acknowledgement, steering, hand-over, idle end |
| `src/tools/` | the superagent's fixed tools (no shell) |
| `src/ledger/` | the ledger (append-only log, replayed in memory), kinds, derivation of state and ball, condition checks, stall check, morning digest, read-only views of the leads' ledgers |
| `kinds/` | the framework's kinds: `pr`, `issue`, `release`, `job`, `gate`, `decision` |
| `src/scheduler.ts`, `src/gates/` | `schedules/*.toml`, gates, `github-patrol` |
| `src/subagents.ts` | child runs from `subagents/<role>.toml` |
| `src/dispatcher/` | the dispatcher: `dispatch.toml` and its rules, the socket and audit, the Koushi owner client, `agentd` over SSH, provisioning, the superagent's client |
| `src/agentd/` | `agentd`: command parsing, `workers.toml`, the tmux runner, the disk record, `serve-ssh` |
| `src/lead.ts` | the lead role: memory guard, who may wake it, intake, the program's wakes (`wakeFor*`) and its ten-minute check |
| `src/memory.ts` | the memory layout and its full-text index |
| `src/matrix/` | the Matrix interface; the appservice (`appservice.ts`, `wake.ts`); Koushi's command-line client; a console stand-in |
| `deploy/` | launchd and systemd units for the programs; `deploy/matrix/`: the homeserver (build, config, registrations, check list) |
