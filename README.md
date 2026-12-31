# Agent swarm

Status: all three phases are implemented and running — the superagent and the leads on this Mac, workers
headless on this Mac and over SSH on three other machines (Claude Code, pi, opencode, Command Code), the dispatcher
enforcing the per-kind limits, and the ledgers, stall checks, digests and schedules in place. Design:
[docs/design.md](docs/design.md). To put it on machines — the homeserver, the configuration repository, the resident
programs, the worker machines and the first run — follow [docs/setup.md](docs/setup.md). The earlier, larger design is
kept in [docs/archive/v1/](docs/archive/v1/design.md).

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

### E2E

`npm run e2e` runs the whole flow against a real Tuwunel on localhost (a fresh temporary database per run, a free port,
federation off, registration by token for the owner, the superagent's and a lead's appservice registrations), with real tmux on a
private socket, the real `agentd` command, dispatcher and worker runner, and the superagent and the lead as programs. Fake: the
models (scripted tool calls), the worker CLI (`e2e/fake-claude.mjs`, stream-json), GitHub. The owner is a real Matrix user driven
through the client API. Scenarios: the job from the owner's ask to the lead's report; a CLI that crashes; an owner DM to a lead
(and a non-owner in a room of two); a slot with leftover work (archived, the previous lead told); a superagent restart while
events arrive. About ten seconds. It needs `tmux` and a Tuwunel binary (`$TUWUNEL`, else `~/.local/src/tuwunel/target/release/tuwunel`,
else `tuwunel` on the PATH); without them it skips. It is not part of `npm test`. Everything it starts is removed afterwards,
also when it fails. The e2e's worker CLI is a fake Claude Code (`e2e/fake-claude.mjs`); `npm run real-run` (see below) drives the real `claude` and the real `pi`.
`.github/workflows/e2e.yml` runs it on Linux.

**The real run** (`npm run real-run [-- claude|pi|both] [--scenario hello|dm|fail|cost|dual] [--repeat N] [--logs <dir>] [--minutes N]`, not part of `npm test` or `npm run e2e`) uses the
same harness with real models: the superagent and the lead on Ollama Cloud through `[models.custom]` (the key from `OLLAMA_API_KEY`
in the environment: `set -a; . secrets.env; set +a`), the worker the real `claude` (logged in) or the real `pi`, a local bare
repository as the scratch repository. The owner asks for a `HELLO.md` commit and its hash; the script prints a pass/fail per step
of the chain, the ledgers, wall time and model calls, and writes the transcripts to `.real-run-logs/`. It spends money and depends
on the models: see `docs/reports/` for what it found. Scenarios: `hello` (default); `dm` (the owner writes to the lead in a DM, no
mention); `fail` (the worker's CLI is killed mid-turn: the failure is posted and the lead reacts); `cost` (a tiny `daily_cost`: the
agent stops and tells the owner once); `dual` (two tasks to one lead, a claude and a pi worker on two slots). `--repeat N` runs
each kind N times (`--repeat 3` is the three-in-a-row check); the script exits 0 only if every run passed every check.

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
checklist to run by hand against the real server, and `deploy/local/README.md` for the whole thing on one Mac.

**DMs.** A room whose joined members are exactly the owner and this agent is a DM (found by asking the server for the
members, cached per room and forgotten at a member event; the `is_direct` flag is not trusted). Every owner message there
wakes the agent, with or without a mention, a new top-level message is a new thread, and the agent answers in the DM (the
superagent's `matrix_send` room `owner` is then the DM, room `sir` the shared room). A lead records the request as an owner
instruction in its own memory and plans it in its own ledger, so the superagent sees it with the leads' ledgers. Anyone else in
a room of two is dropped and logged, and an invite with `is_direct` is accepted from the owner only: agents never open DMs to
each other.

### Starting a lead

A lead is the same program started with another role: responsible for one group of repositories, with its own memory
and its own task ledger. Its tools are `matrix_read`; `matrix_send` (a reply in the thread it was woken in, or with `report: true` a new message in `#sir`: a lead posts its results itself); `repo_read`,
`pr_read` (diff, review comments and threads) and `ci_logs` on its repositories and its upstream; `gh` (read on its repositories and its upstream; write on its own
repositories only: comment, label, create/edit/close issues and PRs, tags, releases; never merge, review or delete); `task_*` and `memory_*` on its own ledger and memory; `scratch_*`;
`config_read`; `subagent_start`; `worker_request`; `pr_merge`; `upstream_request` (a request in `#sir` that wakes the upstream lead, whose program adds a step "requested by ..." to the upstream lead's own ledger, and a linked
`waiting` step in its own ledger). No shell, and no `worker_spawn`: only the superagent
starts workers. `worker_request` (kind, repo, step, priority 1 to 9, brief) posts in `#sir` mentioning the superagent and records an event on the lead's own ledger. `pr_merge` merges a PR of its own repositories with the repository's own method; GitHub's rules decide and a refusal comes back with its reason.
Describe the lead in `leads/<name>.toml` (see `examples/config/leads/lead-a.toml`: `name`, `repos`, `upstream`, `model`,
and optionally `askers`, `account_id`, and with the appservice `user_id`, `listen` and `work_room`: the lead's own work room,
where its workers are heard and nowhere else) and start it:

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

**Slot accounts through the appservice.** With a `[matrix]` table in `dispatch.toml` (instead of `[koushi]`: the two are
alternatives; see `examples/local/dispatch.toml`) the dispatcher makes a slot's account usable through the superagent's
appservice registration: it registers the slot's user if it is missing, takes it out of every room but the job's, invites it
to the lead's work room (`[lead.<name>] room`) as the superagent and joins it, logs it in (`m.login.application_service`)
for its token, opens the job thread (a message in the work room as the superagent, mentioning the slot only: the brief that
`worker_spawn` was given as `brief` and `step`), builds the runner config (`examples/channel/runner.json`: homeserver,
slot user and token, room, thread root, the lead, the allowed senders, the wake budget) and hands it to `agentd prepare
--runner-config-stdin` on its standard input (no file on the dispatcher's disk, no argument); `agentd` writes it into the slot with mode 0600. The worker then starts as `worker-runner` in
the prepared slot, the lead hears its answers in its work room, and the lead is woken. The token is the superagent's
`as_token`, read from the environment variable `as_token_env` names; the dispatcher needs it and the superagent's model never
sees it. Because the config travels on standard input, machines over SSH work too (the restricted key's `agentd serve-ssh` passes it on).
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

Before asking a reporter to take an issue, check the linked PRs in `gh action=issue`. It shows up to 20 PRs linked
by GitHub, including drafts and closed PRs, with each author's login and the state of the PR. If the lookup fails,
the links are marked `unknown`. Routine issue checks in the ledger still use only REST. `github-patrol` shows `closes=`
on PRs and `linked_prs=` on issues from the same repository using the open list it already reads.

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

`AGENTD_TMUX_SOCKET` names the tmux server (`tmux -L`, default `agentd`), for a second set of workers or a test.

Tests: `npm test` runs `agentd` against a fake tmux (`test/agentd/fake-tmux.ts`) that runs each worker's wrapper with `sh`, so
the agentd cases need no `tmux`. The one end-to-end case, `test/e2e/flow.test.ts` (the whole flow with a fake homeserver, the
superagent, a lead, the dispatcher, `agentd` and the runner with the fake CLI), starts real workers in a private tmux server
(`AGENTD_TMUX_SOCKET`) and is skipped when `tmux` is absent; it is the only place the real tmux calls (`-t =name:` targets,
`list-panes -F`, the config) are exercised, so try the commands above once on each machine as well.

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

### The worker runner

`worker-runner` (`dist/runner/cli.js`) is what `agentd` starts for a Claude Code worker, in the slot's directory. A worker in an
interactive terminal answers on its screen and reaches Matrix only if it remembers to call a send tool, so the worker runs
headless and the runner reports for it:

- It starts `claude -p --input-format stream-json --output-format stream-json --verbose` as a child process (the `claude`
  command itself, not an SDK) and keeps that one session across turns: each user turn is one JSON line on stdin
  (`{"type":"user","message":{"role":"user","content":"..."}}`), and each turn ends with a `result` message on stdout
  (`subtype`, `is_error`, `result`, `permission_denials`). Flags and message types:
  [headless](https://code.claude.com/docs/en/headless), [CLI reference](https://code.claude.com/docs/en/cli-reference),
  [Agent SDK TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript).
- **In:** it long-polls the classic `/sync` with the slot's token, filtered to the job's room. A message in the job thread that
  mentions the slot (`m.mentions`), from an allowed sender and within that sender's wake budget (`wake_budget`), becomes the
  next turn. Messages that arrive during a turn are queued, in order, and go into the next turn together. The first sync
  delivers the thread's opening message.
- **Out:** at the end of every turn the final answer is posted to the thread, mentioning the lead. An answer over the limit
  (30000 bytes by default) is split into numbered parts; only the last one mentions the lead. A tool the CLI was denied is named
  at the end of the post; the session goes on.
- **Failures:** a non-zero exit or crash of the CLI, a turn that ends in an error, a turn over the timeout
  (`--turn-timeout-seconds`, default 1800), or the token being refused: the runner posts "The worker stopped: ..." with the
  last lines of stderr, mentioning the lead, and exits 1 so `agentd list` shows `exited 1`. A clean exit of the CLI, or a
  SIGTERM/SIGHUP/SIGINT to the runner, posts that the worker stopped and exits 0.
- **Log:** everything (messages in, turns, tool calls and results, stderr of the CLI, the posts) goes to the runner's stdout,
  which is the slot's log that `agentd tail` reads. Long tool output is cut at 4000 characters per line.
- **No prompts:** permissions come from the kind in `workers.toml` (`--permission-mode`, `--allowed-tools`, and anything after
  `--` goes to `claude`); see `examples/agentd/workers.toml`. A call that is not allowed is denied, not asked.
- The CLI is behind a small interface (`src/runner/adapter.ts`); Claude Code and pi are implemented. Codex (`codex exec --json`,
  `resume`) is to be added as an adapter.
- **pi** (`--cli pi`, `src/runner/pi.ts`): `pi --mode rpc --no-session`, one process and one session across turns, a turn is one
  `prompt` command and ends at `agent_settled`; the answer is the text of the last assistant message, a provider error or an
  aborted run is a failed turn. The model comes from the kind (`--provider --model --base-url --api --api-key-env`): the runner
  writes a `models.json` for it in `.agent/pi` and runs pi with `PI_CODING_AGENT_DIR` there, so the user's own pi setup is not
  used. pi never holds the key: the runner reads it from the environment variable named and starts a localhost proxy for the
  worker (`src/runner/keyproxy.ts`) that adds the `Authorization` header and forwards to `--base-url` only; pi gets the proxy's URL, a
  random placeholder key and an environment without the variable, and nothing of the key is written to the slot. pi has no permission prompts
  and, here, no MCP: it has no Matrix tools, only the runner posts. See `examples/agentd/workers.toml`.

Its configuration is one JSON file in the slot, `.agent/runner.json` (the default for `--config`), with the slot's token: see
`examples/channel/runner.json`, placeholders only. `agentd prepare <slot> --repos ... --runner-config-stdin` reads such a config from standard input, checks it
and writes it into the slot with mode 0600.

The worker may also post on its own: the runner gives `claude` an MCP server (`matrix-tools`, `dist/channel/cli.js`, the same
config file) with `matrix_send` (into the thread; `mentions` is a required argument) and `matrix_read`. It is optional (turn it
off with `--no-matrix-tools`); nothing depends on the worker calling it. The Channels approach (`claude/channel`
notifications, `--dangerously-load-development-channels`) is gone.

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
