# Agent swarm

Status: phase 1 (the superagent alone, no workers) is implemented; phases 2 and 3 are not. Design:
[docs/design.md](docs/design.md). The earlier, larger design is kept in
[docs/archive/v1/](docs/archive/v1/design.md).

One **superagent** runs a project for its owner. You talk to it in a Matrix
room. It does not do the work itself: it starts **workers** (Claude Code,
Codex, pi, ...) on your machines with a small daemon, briefs them in Matrix,
follows up, and tells you the result. **Advisors** keep long-term knowledge of
a repository and answer questions from the superagent and workers; they can
do nothing else. Only the superagent can start agents, through the
**dispatcher**, a program that enforces the rules. Scheduled patrols wake the
superagent only when something changed.

## What it looks like

- You write in `#sir`: "koushi: the CI on macOS is red since yesterday.
  Find out why." The superagent answers within seconds that it started a
  worker, and later reports the cause and the fix PR.
- Every ten minutes a script checks the repositories. When something changed,
  the superagent reads the difference and tells you what matters; when
  nothing changed, no model is called.
- You can keep writing while it works. The same run picks up your new
  messages; other threads and the patrols are not held up.
- You can follow each job in `#sir-work`, one thread per job.

## The pieces

| | What it is |
| --- | --- |
| superagent | a small harness of our own on an LLM API; plans, delegates, reports; no shell |
| advisors | the same harness with read-only tools and their own memory; answer questions only |
| dispatcher | a small program, the only holder of `agentd` keys; checks who may start what |
| `agentd` | a minimal daemon that keeps CLI agents running in terminals; reached over SSH |
| workers | ordinary CLI agents, each with its own Matrix account through Koushi |
| Koushi | holds the Matrix accounts and wakes agents |
| project configuration | a private git repository: purpose, rules, schedules, machines |
| memory | a local git repository written by the superagent, kept forever |

Koushi is the first project; its current superagent is building the rest.
Others move after it runs well. Advisors are implemented (below); the dispatcher is designed but
not implemented yet.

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

# With Matrix: needs the Koushi command-line client (`koushi`) on PATH, signed in as the superagent's account
npm start -- --config /tmp/demo-config --memory /tmp/demo-memory
```

### Starting an advisor

An advisor is the same program started with another role. It has seven tools (`matrix_read`, `matrix_send` for replies
only, `repo_read`, read-only `gh`, and `memory_read`/`memory_write`/`memory_search` on its own memory), no task tools, no
subagents, no shell. Describe it in `advisors/<name>.toml` (see `examples/config/advisors/koushi.toml`: `name`, `area`,
`repos`, `model`, and `askers`, the Matrix ids besides the owner that may ask it) and start it:

```bash
npm start -- --config /tmp/demo-config --role advisor --advisor koushi
```

Its memory is `<project>-advisor-<name>/` next to the configuration directory (`--memory <dir>` overrides it); its
cursors are in `~/.local/state/agent-swarm/<project>-advisor-<name>/`. It refuses to start on the superagent's
memory: a directory equal to `--superagent-memory <dir>` or to `<project>-memory` next to the configuration, or one
that holds a task ledger. Only the owner and the `askers` are answered; Koushi's wake filter is the hard boundary.

It learns from messages on the same lane. A message whose first line is `advisor-input: debrief <job>` (the superagent
forwards a worker's report) or `advisor-input: patrol-diff <gate>` (the difference a gate of its area found) is
recorded in its memory; any other message is a question and is answered in its thread.

State that is not memory (cursors, scheduler bookkeeping, scratch directories) goes to
`~/.local/state/agent-swarm/<project>/`, or to `--state <dir>`. `--reindex` rebuilds the memory's full-text index.
In `console` mode the GitHub tools and gates call the `gh` command-line client, so use a repository you can read,
or remove the schedule files from the copy.

`github-patrol` marks each PR and issue author `member` or `external`. That is a list you keep, `[github] members =
[...]` in `project.toml` (logins, case-insensitive); it is not GitHub's author association, which `gh` no longer
offers and which does not exist for repositories owned by a user. With no list, the repository owner
(`gh api repos/<repo> --jq .owner.login`, read once per repository per patrol) is the only member.

To keep it running: `deploy/superagent.plist` (launchd) or `deploy/superagent.service` (systemd). They only
restart the program; every scheduled job is in the program's own scheduler.

### Where things are

| | |
| --- | --- |
| `src/daemon.ts` | the resident program: Matrix feed, scheduler, ledger checks, lanes |
| `src/lanes.ts`, `src/session.ts`, `src/run.ts` | one run per lane; context assembly; the agent loop with budget, acknowledgement, steering, hand-over, idle end |
| `src/tools/` | the superagent's fixed tools (no shell) |
| `src/ledger/` | event log, state cache, rules, condition checks, stall check, morning digest |
| `src/scheduler.ts`, `src/gates/` | `schedules/*.toml`, gates, `github-patrol` |
| `src/subagents.ts` | child runs from `subagents/<role>.toml` |
| `src/advisor.ts` | the advisor role: memory guard, who may ask, debrief and patrol-diff intake |
| `src/memory.ts` | the memory layout and its full-text index |
| `src/matrix/` | the Matrix interface; Koushi's command-line client; a console stand-in |
