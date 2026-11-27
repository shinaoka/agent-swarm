# Agent swarm

Status: proposal (2026-11), not built yet. Full design:
[docs/design.md](docs/design.md).

One swarm of AI agents runs several projects (tensor4all, Koushi, sparse-ir) on
our own machines. In each project you talk to one agent, the project's
**chief**, in one Matrix room. The chief hands the work to a **superagent** for
each repository, which runs **workers** on the machines. You can watch
everything from your phone.

## What you can do

Everything below is a message in your project's chief room (`#t4a-chief` for
tensor4all), in plain language.

| You write | What happens |
| --- | --- |
| "tenferro-rs: einsum got slower since last week. Find out why and fix it." | The tenferro superagent plans the work, starts workers, gets the fix reviewed and merged, and the chief tells you when it is done. |
| "What is everyone doing? Anything waiting for us?" | A short status of every repository, and the decisions that need a human. |
| "Benchmark PR #2710 on a quiet machine." | A quiet mini PC is reserved for the run automatically, nothing else runs on it meanwhile, and it is released afterwards. |
| "Stop all benchmark jobs today, I need minipc-1." | Queued and running bench jobs stop; the machine stays free until you say so. |
| "Stop all." | Every agent of the project stops. |
| "Ask Bob before touching the colmat API." | The chief remembers who asked what and when, and asks the project owner if two operators disagree. |

You can also open the project's other rooms to watch what an agent is doing.
Writing there wakes nobody: instructions go through the chief room only.
Several chosen people per project (the **operators**) can give instructions,
with the Matrix account they already have; everyone else has no access.

## A morning with the swarm

An invented example from tensor4all. Names, numbers and measurements are made
up.

**1. You ask, in `#t4a-chief`.** An operator asks for a fix; the chief hands it
on. Later another operator asks for a status, and the chief answers from what
is on GitHub and what is running.

![#t4a-chief room](docs/figures/swarm_room_chief.svg)

**2. The chief briefs the superagent, in `#t4a-tenferro-rs`.** The superagent
answers with its plan. People only read this room.

![#t4a-tenferro-rs room](docs/figures/swarm_room_repo.svg)

**3. Workers run on a machine, in `#t4a-host-minipc-1`.** Each job is one
thread. The broker reserves the quiet machine for the bisect; another job waits
until it is released. Every message starts with the job's tag, so the job is
easy to follow even in an app that does not show threads.

![#t4a-host-minipc-1 room with a job thread](docs/figures/swarm_room_host.svg)

**4. Superagents report, in `#t4a-status`.** The chief reads this room and tells
you what matters, as in step 1 at 11:26.

![#t4a-status room](docs/figures/swarm_room_status.svg)

## Several projects, kept apart

Each project has its own chief, superagents, rooms, memory, GitHub access, LLM
keys and budget. An operator of sparse-ir sees sparse-ir and nothing else. The
projects share only the machines, divided by a share and priority the owner of
the swarm sets.

Above the chiefs, the owner of the swarm has an **owner chief** in
`#swarm-owner`. It answers "what is going on everywhere", passes news between
chiefs, and can pause or stop jobs. It cannot start work, write to GitHub or
order a chief around: each project's operators stay in charge of their project.

![#swarm-owner room](docs/figures/swarm_room_owner.svg)

## The rooms

| Room | What happens there | People |
| --- | --- | --- |
| `#<p>-chief` | operators give instructions, the chief answers | the project's operators write |
| `#<p>-status` | superagents report to the chief | read |
| `#<p>-<repo>`, one per superagent | the chief gives a superagent its work | read |
| `#<p>-host-<machine>`, one per machine | workers do jobs, one thread each | read |
| `#swarm-owner` | the owner talks to the owner chief | the owner |
| `#swarm-chiefs` | chiefs report, the owner chief relays | read |
| `#swarm-hosts` | brokers; the owner chief or owner pauses machines | the owner |

`<p>` is the project's prefix: `t4a`, `koushi`, `sir`. Each project's rooms are
one Matrix space. Jobs are threads, so the number of rooms does not grow with
the work.

## Behind the scenes

Only the chiefs, the superagents and the workers are AI agents. The rest are
ordinary programs that always behave the same way.

| | AI agent? | Where |
| --- | --- | --- |
| owner chief, chiefs, superagents, workers | yes | one container each |
| host broker: starts and stops containers, reserves machines | no, a daemon | one per machine |
| host scheduler: starts patrols at set times | no, systemd timers / launchd | one per machine |
| Koushi: holds the Matrix accounts, wakes agents | no, a daemon | one per machine |
| management machine: image registry, package caches, memory repositories | no, services | one, on the LAN |

A superagent asks for a job by mentioning a machine's broker in that
machine's room, so the job can run on any machine that fits (for example, a
quiet one for a benchmark), even one outside our LAN. No VPN is needed. Images and packages come from the
management machine over the LAN, so a job never waits for a download from the
internet. Details: [Host brokers](docs/design.md#host-brokers),
[The management machine](docs/design.md#the-management-machine).

## Does it remember?

Yes, in plain files in a private git repository per project, on the management
machine, so a restart or a full context loses nothing and any operator can read
what an agent remembers.

- **The chief remembers what you said.** Every instruction, word for word with
  who and when, standing orders such as "no benchmarks on minipc-1 today" with
  an expiry, the questions it is waiting for you to answer, and the
  cross-repository priorities.
- **Superagents remember little.** They re-read GitHub and the running jobs on
  every wake, plus a one-page handoff and their work log. What can be looked up
  is never copied.
- **Workers remember nothing** beyond their job.
- **The rules are shared and read-only.** Agents propose rule changes when you
  keep correcting the same kind of decision; the project owner accepts or
  rejects them.

Details: [Memory](docs/design.md#memory).

## What you no longer do

- Read agents' terminal screens: each job's conversation is in its thread.
- Reserve a benchmark machine by hand, or check that nothing else is running.
- Put GitHub tokens or API keys on agent machines. Agents never see a secret.
- Merge by hand: a merge happens only when the review and CI rules are met,
  checked by a program, not by the agent's good intentions.

## Why it is safe

- Every agent, including every worker, runs in a container with no secrets and
  no direct internet access. The host adds credentials only to requests the
  agent's role allows.
- LLM access uses API keys held by the host, one per project and role, each
  with a spending limit. No agent uses anyone's personal subscription.
- The agents live on our own Matrix homeserver with end-to-end encryption.
  Their rooms do not federate, invites from outside are refused, and an agent
  wakes only for people on its list. A machine acts only on requests from
  devices the owner has verified.
- Decisions that need a human (public APIs, releases) are still made by a
  maintainer on GitHub.

## Read more

[docs/design.md](docs/design.md) has the full design:

- projects and the infrastructure, the owner chief, letting other people in
- agents and profiles: residents and jobs, worker slots, host brokers
- placement: machine labels, exclusive leases for benchmarks
- memory: what the chief and superagents keep, and where
- Matrix: rooms, who may wake whom, the homeserver with end-to-end
  encryption, operators, thread-and-tag rules, one device per account
- networks (control over Matrix, data on the LAN, no VPN) and the management
  machine
- security: threat model, containers, proxies, LLM credentials, merge broker
- the agent image, build order and cutover per project, requests to Koushi,
  open decisions

The figures are generated by
[`docs/figures/make_figures.py`](docs/figures/make_figures.py).
