# Agent swarm

Status: design (2026-11-28), not built yet. Design:
[docs/design.md](docs/design.md). The earlier, larger design is kept in
[docs/archive/v1/](docs/archive/v1/design.md).

One **superagent** runs a project for its owner. You talk to it in a Matrix
room. It does not do the work itself: it starts **workers** (Claude Code,
Codex, pi, ...) on your machines with a small daemon, briefs them in Matrix,
follows up, and tells you the result. Scheduled patrols wake it only when
something changed.

## What it looks like

- You write in `#sir`: "sparse-ir-rs: the CI on macOS is red since yesterday.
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
| `agentd` | a minimal daemon that keeps CLI agents running in terminals; reached over SSH |
| workers | ordinary CLI agents, each with its own Matrix account through Koushi |
| Koushi | holds the Matrix accounts and wakes agents |
| project configuration | a private git repository: purpose, rules, schedules, machines |
| memory | a local git repository written by the superagent, kept forever |

sparse-ir is the first project. Others move after it runs well.
