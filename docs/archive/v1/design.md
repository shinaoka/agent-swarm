# Agent swarm: design

This page holds the full design. Start with the overview,
[README.md](../README.md), which shows what using the swarm looks like.

Status: proposal for review (2026-11). Nothing here is implemented. The design
started in tensor4all-meta and moved here when it grew to cover several projects.
For tensor4all, the fleet that runs today is described in
[`tensor4all-agent-rules/docs/agent-fleet`](https://github.com/tensor4all/tensor4all-agent-rules/blob/main/docs/agent-fleet/README.md),
and the rules every superagent follows are in
[`rules/common/superagent.md`](https://github.com/tensor4all/tensor4all-agent-rules/blob/main/rules/common/superagent.md).
Those stay authoritative until the cutover described in "Build order and cutover".

The examples use tensor4all because it is the largest project; the same holds
for every project on the swarm.

## The problem

Today one orchestrator, a single Claude Code session on a laptop, supervises the
whole tensor4all ecosystem, and other projects (Koushi, sparse-ir) are run by
hand next to it. It reads every agent's screen through herdr, patrols every
repository, reviews and merges.

- **It does not scale.** Every repository's issues, pull requests and agent
  screens pass through one context window. As repositories and agents are added,
  rounds get longer, context fills sooner, and handoffs become more frequent.
- **It is a single point of failure.** Its scheduled rounds live in one process
  on one laptop and expire after 7 days.
- **Agents run on bare hosts with real secrets.** Each machine holds a GitHub
  token in `gh`'s config or `GH_TOKEN`, provider API keys in
  `~/.pi/agent/auth.json` or the environment, and Claude Code logins. Agents run
  in bypass-permissions mode and read untrusted text all day: issues and
  comments from outside contributors, web pages, CI logs. One successful prompt
  injection can read and send every one of those secrets.

## The proposal in one paragraph

The swarm is one **infrastructure** (machines, brokers, proxies, a Matrix
homeserver, a management machine) shared by several **projects** (tensor4all,
Koushi, sparse-ir, ...). Inside each project, give each repository (or small group of repositories) its own resident
**superagent**, and put one **chief** above them. Projects are kept apart; the
owner of the infrastructure has a read-and-relay **owner chief** across them.
Residents have their own Matrix
accounts, hosted by Koushi Core, and talk in Matrix rooms instead of through
screen scraping. Workers are short-lived jobs that residents start through a
host-side broker. Every agent, resident or worker, runs in a container that holds
**no secrets**: GitHub, LLM-provider and Matrix credentials stay on the host,
behind proxies that add them to requests the policy allows. Each host's broker
owns that host, so a benchmark can lease a quiet mini PC exclusively. A few
chosen humans per project, the operators, give instructions in one room, to
that project's chief, and can read the project's other rooms.

## Projects and the infrastructure

The swarm serves several projects at once (tensor4all, Koushi, sparse-ir) and
must let other people take part in one project without giving them the others.
So it has two layers.

| Layer | Owned by | Holds |
| --- | --- | --- |
| **Infrastructure** | the owner of the swarm | the machines, host brokers, proxies, Koushi on each machine, the management machine (registry, caches, state repositories), the owner chief, and the agent accounts on the owner's Matrix homeserver |
| **Project** | the project's owner and operators | one chief, its superagents, its profiles and judgment pack, its rooms (one Matrix space), its state repository, its GitHub App installation, its LLM keys and budget, its share of the machines, its operator list |

Nothing in one project can read or write another project's repositories, rooms,
memory or keys. What projects share is the machines, and the brokers divide
those by a share and priority per project that only the owner sets.

### Owner chief: relay, not boss

A chief per project keeps each chief's context to one project and each
project's damage to itself. Above them sits one **owner chief**, for the owner
of the infrastructure, with deliberately little power:

| The owner chief can | The owner chief cannot |
| --- | --- |
| read every chief's `handoff.md` and open questions, and answer "what is going on everywhere" | read a project's repositories beyond what a chief wrote, or its rooms other than `#swarm-chiefs` |
| relay between chiefs in `#swarm-chiefs` ("sparse-ir-rs 1.3 is out; tensor4all can bump") | instruct a chief: a chief treats its messages as requests, like an issue from another project, and its own operators decide |
| pause or stop jobs of one project or all, by telling the brokers in `#swarm-hosts` (the safe direction) | start jobs, write to GitHub, change any project's priority or pack |

Its memory is the owner's instructions to it and the relays it still owes,
kept like a chief's. Real cross-project work is still an issue in the other
project's repository, so it is recorded where that project looks.

### Example size

| | tensor4all (`t4a`) | Koushi (`koushi`) | sparse-ir (`sir`) |
| --- | --- | --- | --- |
| superagents | 5 | 1 | 1 |
| operators | the owner, a few maintainers | the owner | the owner, a co-maintainer |
| hosts used | 3 | 3 | 3 |

With one owner chief, three chiefs, seven superagents and three hosts (each
with two slots and a broker account), the swarm has 20 Matrix accounts and 25
rooms (see "Rooms").

### Letting other people in

A person joins one project with the Matrix account they already have, on any
server: they are added to that project's operator list and invited to its
rooms, which then federate (see "The homeserver"). They see that project's
Matrix space and nothing else. A project whose community does not want to depend on one
person's machines can later run its own copy of the infrastructure: everything
in this design is per machine or per project, so it splits cleanly.

## One kind of agent, two lifetimes

Superagents and workers must be told apart, but making them two different
systems would double everything. Instead there is one kind of agent, described
by a **profile**, and profiles differ along two axes only:

- **Lifetime.** A **resident** runs continuously, has its own Matrix account,
  and is woken by Koushi. A **job** is started for one task or one scheduled run
  in a fresh container on a worker slot, and ends; its result is what it left on
  GitHub plus its Matrix thread.
- **Scope.** Which repositories it may touch, which GitHub operations the proxy
  allows it, which hosts it may reach, and which judgment pack it reads.

Everything else is the same: the same image, the same harnesses (Claude Code,
Codex, pi, DeepSeek Harness), the same container rules, the same proxies. A
profile is a small file:

```toml
# projects/tensor4all/profiles/tenferro-sa.toml
project = "tensor4all"       # set by the directory; a profile never crosses projects
lifetime = "resident"
matrix_account = "@tenferro-sa:example.org"
repos = ["tensor4all/tenferro-rs", "tensor4all/tenferro-sci-rs"]
github = "superagent"        # capability set in the GitHub proxy
egress = "none"              # only the LLM proxy
harness = "claude"
model = "opus"
pack = "tensor4all"          # judgment pack, mounted read-only
may_launch = ["impl", "review", "bench", "triage"]

# projects/tensor4all/profiles/impl.toml
lifetime = "job"
github = "impl"              # push agent/* branches, open PRs; repo set per job
egress = "build"
harness = "claude"
model = "sonnet"
```

Who is what:

| Agent | Lifetime | Typical profile |
| --- | --- | --- |
| owner chief | resident, one for the swarm | reads every chief's handoff; relays between chiefs; may pause or stop jobs, never start them |
| chief | resident, one per project | the project's repositories read-only; may mention its superagents |
| repository superagent | resident | its repositories; dispatch, label, review, merge through the broker |
| impl / review / bench worker | job | one repository and one issue or PR, set when it is launched |
| stateless patrols (issue triage, red-PR watch, CI digest, upstream watch) | job, on a schedule | one repository, read plus labels and comments |

```mermaid
flowchart TB
  H["Operators<br/>(chosen humans, any Matrix client)"]
  C["chief (resident)"]
  subgraph R["repository superagents (resident)"]
    S1["@tenferro-sa"]
    S2["@t4a-rs-sa"]
    S3["@backend-sa"]
  end
  LB["Host brokers"]
  subgraph J["jobs (fresh container on a worker slot)"]
    W1["impl #123"]
    W2["review PR #456"]
    W3["triage (hourly)"]
  end
  H <-- "#t4a-chief" --> C
  O["owner chief"] -. "reads handoffs, relays" .-> C
  C -- "mention in #t4a-&lt;repo&gt;" --> S1 & S2 & S3
  S1 & S2 & S3 -. "reports, no mention" .-> ST["#t4a-status"]
  ST -. "room set to all" .-> C
  S1 -- "launch / interrupt / stop" --> LB
  LB --> W1 & W2
  S1 -- "mention in job thread" --> W1
  W1 -. "progress; mention only when blocked or done" .-> S1
  CRON["host scheduler"] --> LB --> W3
```

Why this split, and not more:

- **Only residents carry state, and as little as possible.** A superagent does
  not keep task status in a ledger it has to update. It derives the status of
  each task on every wake from the facts that already exist: GitHub (PR, draft,
  CI, review labels, merge, issue closed) and the broker's list of running jobs.
  It stores only what cannot be derived: which job it started for which task,
  and what it is waiting for. Ledgers that someone must remember to update drift
  from the truth; derived state does not. See "Memory".
- **Patrols are stateless jobs.** Issue triage (label, close what a merged PR
  fixed, fold duplicates) reads GitHub from scratch each run and writes nothing
  but its GitHub actions and a four-number report (closed, labelled, folded, net
  change). It needs no memory, so it is a scheduled job,
  not a resident. Splitting triage from dispatch is what keeps either from being
  starved of attention.
- **Workers talk over Matrix through slots, not accounts of their own.**
  Creating a Matrix account and a Koushi sign-in per job is too heavy. Instead each host has a few long-lived **worker
  slot** accounts (`@host-a-w1`, `@host-a-w2`, ...). A job runs in a fresh
  container bound to one slot for its lifetime; the next job on that slot gets a
  fresh container. See "Worker slots".
- **A profile can change lifetime.** If one repository's triage grows into real
  ongoing work, its profile becomes a resident with an account. Nothing else
  changes.

### Host brokers

Today the orchestrator drives herdr directly: it can start an agent in any pane,
read any screen, type into any pane. Handing that to an agent in a container
would give it every other agent on the machine. Instead every machine runs one
**host broker**, the only way to start, stop or interrupt an agent there.

#### What is a program, and what is an agent

Only the chief, the superagents and the workers are LLM agents. Everything else
on a machine is an ordinary program with fixed behaviour:

| On every machine | Kind | Runs as | Does |
| --- | --- | --- | --- |
| host broker | program (daemon), no LLM | systemd service (launchd on macOS), outside any container | starts and stops containers, holds slots and leases, answers requests in Matrix, posts the host state and lease notices |
| host scheduler | OS feature, not a separate program | systemd timers (launchd on macOS) | at set times runs `swarm-broker launch --profile triage ...`; nothing else |
| Koushi Core | program (daemon) | the headless `koushi` daemon (the desktop app on macOS) | holds the Matrix sessions of the accounts on this machine, wakes agents |
| proxies, merge broker | programs (daemons) | systemd services | add credentials to allowed requests, check merge rules |
| agents | LLM agents | one container each | the actual work |

So "the broker decides" always means fixed code decides, never a model.

#### How they talk

There is no network path between brokers and no VPN. Everything that crosses
machines goes through Matrix, where the homeserver already authenticates every
sender and, with end-to-end encryption, every sender's device.

| From → to | Channel | How the caller is identified |
| --- | --- | --- |
| superagent → a broker on any machine | a message in the project's host room for that machine, mentioning `@<machine>-broker`, in a fixed request grammar | the Matrix sender, from a device the owner has verified |
| broker → everyone | replies in the job's thread, and a state event `org.swarm.host` in each of its host rooms | its bot account (`@<machine>-broker`) through the local Koushi |
| owner chief or owner → all brokers | `pause` / `resume` / `stop` in `#swarm-hosts` | the Matrix sender |
| host scheduler → broker | the broker's command line on the same machine | local user permission |
| agent ↔ Matrix | Koushi's IPC socket mounted into the container, bound to one account | Koushi profile |

A broker is not an LLM agent: it is a Koushi client program that is woken by
mentions like any agent, parses the request with a strict grammar, and ignores
everything else. Its requests and answers are ordinary text, so people read
them in the thread like any other message:

| Request (a superagent writes) | Meaning |
| --- | --- |
| `[tenferro-rs#2709] @minipc-1-broker launch profile=bench repo=tensor4all/tenferro-rs` | start a job on a free slot of this machine; the broker chooses image, mounts, runtime, egress and GitHub capabilities from the profile, never from the request. The message becomes the job's thread root |
| `@minipc-1-broker interrupt` / `stop`, in a job's thread | only for jobs the sender started |
| (no request) | the state event `org.swarm.host` in the host room always shows the machine's labels, free slots, current lease, queue length and whether it is paused |
| `@minipc-1-broker pause project=t4a` / `resume`, in `#swarm-hosts` | stop admitting jobs of one project, or of all; owner chief and owner only |

The broker checks every request against its own copy of the profiles: the
sender must be a superagent of the project that owns the room, and the profile
must be in its `may_launch`. A request from an unverified device is refused, so
a stolen access token used from a new device cannot start anything.

#### A superagent can place work on any machine

A superagent may launch the profiles its own profile lists (`may_launch`), of
its own project only, on any machine whose labels satisfy the profile's
`needs`. It reads the machines' state events to choose, and needs no network
access of its own:

```mermaid
sequenceDiagram
  participant SA as tenferro-sa (container on the laptop)
  participant HS as homeserver
  participant BM as broker (minipc-1)
  participant W as worker container (slot minipc-1-w1)
  SA->>HS: read org.swarm.host in the t4a host rooms: minipc-1 is quiet and free
  SA->>HS: in #t4a-host-minipc-1: "[tenferro-rs#2709] @minipc-1-broker launch profile=bench ..."
  HS->>BM: wake (via Koushi on minipc-1)
  BM->>BM: verified device? t4a superagent? bench in may_launch? yes
  BM->>BM: take exclusive lease, quiet checks
  BM->>W: docker run (runsc), worktree + Koushi socket for minipc-1-w1
  BM->>HS: in the thread: "[tenferro-rs#2709] accepted, slot minipc-1-w1, exclusive until 10:30"
  SA->>HS: in the thread: mention @minipc-1-w1 with the task
  HS->>W: wake the worker (via Koushi)
```

- If the machine is busy, the broker queues the job and says so in the thread.
  If its labels do not match, it refuses. Two superagents choosing the same
  free slot at once is resolved the same way: the second one is queued.
- The superagent cannot ask for a mount, a network or a credential; those come
  from the profile on the machine that runs the job.
- A machine outside the LAN (a remote GPU server) joins the same way: it needs
  only to reach the homeserver over HTTPS.

Scheduled patrols are launched by the host scheduler (systemd timers or launchd)
through the same broker, so they get the same containers and the same audit
trail. This also removes the 7-day expiry of session-bound scheduled tasks.

### Worker slots

Once every agent is on Matrix, a worker is instructed and heard the same way a
superagent is:

- Each project has one room per host, `#<p>-host-<name>` (for tensor4all,
  `#t4a-host-minipc-1`). Its members are that host's slot accounts and broker,
  the project's superagents, and the project's operators (read only). Each job
  is one thread in it. Slots are shared by all projects, so a slot is a member
  of every project's room for its host; while it runs a job, the broker lets it
  send only in that job's project room (see "Requests to Koushi").
- The superagent assigns and steers a job by mentioning the slot in the job's
  thread. A slot is woken only by a mention from a superagent.
- The worker posts progress in the thread **without** mentions, and mentions its
  superagent only when it is blocked on a decision and when it is done. A
  superagent's reply to "done" does not mention the slot unless it assigns more
  work, so no loop starts.
- Operators can read any job's thread from a phone. That replaces looking at a
  herdr pane. To change what a job does, they tell the chief (see "Operators").
- How a job's messages are tagged and threaded is in "Job messages: thread and
  tag".

The cost is a handful of extra accounts per host, created once by the homeserver
admin, and a Koushi host (the headless daemon, #2109) on every Linux machine.

### One Matrix device per account, reused forever

Containers never sign in to Matrix. Koushi Core on the host holds each account's
single session, and a container only talks to Core over the IPC socket. So:

- **devices = accounts**, one each, no matter how many jobs or containers run.
  With the example in "Projects and the infrastructure" (one owner chief, three
  chiefs, seven superagents, three hosts with two slots and one broker account
  each) that is 20 accounts and 20 devices;
- a fresh container on a slot reuses the slot's device; so does a restart of
  Koushi, which keeps the device ID and keys in its encrypted store and never
  recreates crypto under a saved device ID (missing or wrong state fails closed
  instead);
- each device is verified once by the owner when the account is first signed
  in (see "The homeserver"); a reused device needs no new verification;
- signing an account out through Koushi removes its device on the homeserver, so
  retiring a slot leaves nothing behind.

A new device appears only if a host's Koushi store is lost and the account is
signed in again, or a resident is moved to another host. The old device should
then be removed on the homeserver; that is part of the host-rebuild checklist.

Two guards keep this true without anyone remembering it:

- **Fixed device names.** Every agent device is named `swarm:<host>:<account>`
  (for example `swarm:minipc-1:minipc-1-w1`), set by Koushi at sign-in. In any
  device list a stray or foreign device stands out at once.
- **A daily device check.** A timer on the management machine lists every
  agent account's devices through the homeserver's admin API. It reports to the
  owner when an account has more than one device, or a device whose name does
  not match the host the account is assigned to. The report is a server notice
  (Synapse) or a message in the server's admin room (Tuwunel), so the check
  needs no Matrix account of its own, and the admin token stays on the
  management machine. The check only reports; removing a device is the owner's
  decision, since an unexpected device may also mean a stolen access token, in
  which case the account's tokens are revoked too.

### Do we still need herdr?

No. Each thing herdr does today has a replacement:

| herdr today | Replaced by |
| --- | --- |
| start an agent in a pane; keep it alive after SSH ends | host broker and container runtime (systemd keeps the broker up) |
| `agent prompt` | a mention in Matrix, delivered by Koushi's wake feed |
| `agent read` (screen scraping) | the job's Matrix thread, plus the harness session log for detail |
| `agent wait` (idle, blocked, done) | broker heartbeat and container state; inside the sandbox there are no approval dialogs to get stuck on |
| `send-keys esc` | `interrupt(job)` |

The swarm does not use herdr at all. There is no interim phase in which the
broker drives herdr panes: the swarm starts only once Koushi can host agents on
the Linux machines and wake every harness we use (see "Build order and
cutover"). For debugging, an operator can attach to a job's container.

## Placement and exclusive leases

Benchmarks need a quiet machine: nothing else running, boost off, the Docker
daemon off the measured cores. Today this is a convention the orchestrator has to
remember. It should be a mechanism.

### Hosts declare labels, jobs declare needs

```toml
# hosts/minipc-1.toml
labels = ["linux", "x86_64", "quiet"]
measured_cpus = "0-7"
slots = 2

# profiles/bench.toml
lifetime = "job"
needs = { labels = ["quiet"], exclusive = true }
```

A superagent picks a machine whose labels match from the host state events;
that machine's broker refuses the request if they do not.

### The host broker owns its host's lease

There is no central scheduler. Each broker is the only authority over its own
host, so exclusivity is a local lock, not a distributed one:

1. An exclusive request is queued on the host. The broker stops admitting new
   jobs there.
2. Running jobs may finish up to a deadline set by priority; after it,
   lower-priority jobs are interrupted and requeued.
3. The broker runs the host's quiet checks (boost off, no other containers,
   Docker daemon CPU affinity, load average) and refuses the lease if any fails.
4. The job runs with `--cpuset-cpus` set to the measured cores. The lease has a
   heartbeat and a time limit, so a crashed holder cannot lock the machine
   forever.
5. On exit the broker releases the lease and admits queued jobs again.

People see the lease too: the broker posts "minipc-1 exclusive for tenferro
bench #491 until 14:30" in the host room of the job's project.

Across projects, the order of the queue and the deadlines in step 2 come from a
per-project share and priority in the host configuration, which only the owner
edits. A project's agents cannot raise their own priority.

### Scheduled measurements, without self-hosted runners

The weekly full CPU benchmark and other scripted measurements are scheduled
**bench jobs**: the host scheduler asks the broker for the `bench` profile, the
broker takes the exclusive lease, and the job runs the benchmark script checked
into the benchmark repository, so runs stay comparable. The job posts its
summary in its thread and pushes results like any other job.

We do not use GitHub Actions self-hosted runners. The broker already gives what a
runner would (labels, a queue, one exclusive job at a time, logs), and a runner
would add a second scheduler on the same machine that has to share the lock, plus
the risk GitHub warns about for self-hosted runners on public repositories.

If the number of machines grows well beyond a handful, a batch scheduler (Slurm's
exclusive allocation and node features do exactly this) can take over placement
from the brokers. It is not needed at the current size.

### Judgment packs

The rules and judgment a superagent applies (when to label `ai-ready`, what
counts as a good PR, the maintainer's preferences) are kept per project in a
private **judgment pack**, separate from the mechanism. The pack is mounted
read-only into the container. Agents propose changes to it; only the project's owner
accepts them. Keeping it read-only also means that a taken-over agent cannot
rewrite the rules the next agent will follow.

### Memory

Residents run for weeks; their sessions do not. A context fills up, a harness
is updated, a machine reboots. Whatever an agent must still know after that is
its memory, and it has to live outside the session. The mechanisms below come
from the maintainer's current orchestrator, where they were tried first.

#### Five layers, each with one owner

| Layer | What it holds | Written by | Read by | Form |
| --- | --- | --- | --- | --- |
| **World** | PRs, CI, labels, merges, issues; running jobs and leases; room history | GitHub, the brokers, the homeserver | everyone | not stored by agents; derived on every wake |
| **Runs** | which job was started for which task, what it waits for, until when | the superagent that started it | that superagent, the chief | `runs.json`, open runs only |
| **Journal** | what the agent did and why; the current picture | each agent, its own files only | itself, the chief, operators | `worklog/<date>.md` (append-only), `handoff.md` (replaced) |
| **Ledger** | consequential decisions with the rules they relied on, and which ones a human later rejected | agents append decisions; only the project's owner confirms a rejection | the review of rules | `decisions/*.jsonl`, `verdicts/*.jsonl` (append-only) |
| **Judgment pack** | persona, numbered rules, project facts, knowledge, precedents | the project's owner, by accepting proposals | every agent, read-only | a directory pinned by its git tree hash |

The rule that keeps this small: **do not store what can be derived.** Whether a
PR is merged, red or a draft is read from GitHub each time, never copied into a
file that someone must remember to update. Copies drift; the world does not.

#### Superagents: derive, then read the journal

A superagent needs little memory of its own. On every wake, and after any
restart, it:

1. reads its `handoff.md` (a page at most: what it is doing, what it waits for,
   what it promised the chief);
2. reads `runs.json` and checks each run against the world (job state, PR,
   CI). A run whose task is done on GitHub is closed and gets one worklog line;
3. reads the last few days of its worklog only when the first two leave a
   question open.

Every wait in `runs.json` has an `until`; a wait without one is rejected when
written, so nothing waits forever unnoticed. After three failed attempts a run
is parked and reported to the chief.

#### The chief: memory it cannot derive

The chief needs real memory, because its most important inputs exist nowhere
else in machine-readable form: what operators asked for, what they decided,
and what is still owed to them.

| File | Holds | Example |
| --- | --- | --- |
| `instructions.jsonl` | every operator instruction, verbatim, with operator, time, the Matrix event id, and a status (`open`, `done`, `withdrawn`) | "alice 2026-11-28 09:02: find the einsum slowdown" → done 11:26 |
| `standing-orders.md` | instructions that hold until revoked, each with an expiry | "no bench jobs on minipc-1 today (until 2026-11-28 24:00)" |
| `questions.md` | what the chief asked the operators and is still waiting for | "tenferro-rs#2690 needs a human decision" |
| `priorities.md` | cross-repository order of work and dependencies | "colmat 0.4 before tenferro 0.10" |
| `handoff.md` | the current picture, rewritten when it changes | |

Instructions are recorded only from messages by operators in its own `#<p>-chief`. The
Matrix room history is the full record; these files are the index the chief
can read in one go, and every entry points back to its Matrix event.

When the chief's context fills, it starts a fresh session from `handoff.md`,
open instructions, standing orders and open questions. That handoff is its
whole continuity, so it is kept current after every change, not at the end of
a session.

#### Learning: decisions, rejections, proposals

Agents record consequential decisions (merge, close, dispatch, reply, design
call) as ledger lines naming the rule ids they relied on and the pack's tree
hash, so it is always known which version of the rules a decision was made
under. A line with no rule is itself a signal: the rules did not cover the
case.

Programs and agents may flag a later rejection as a *candidate* (a revert, an
operator saying "no, not like that"), but only the project's owner confirms it. When a
rule's confirmed rejection rate passes a threshold, the chief drafts a change
to the pack. The project's owner accepts, edits or rejects it; nothing rewrites the rules
by itself. A rejection that was a misapplication of a correct rule fixes the
procedure, not the rule.

#### Where it lives

Each project has its own private state repository on the management machine,
one directory per agent, mounted into each container. A project's agents never
see another project's state.

```text
<project>-swarm-state/
  pack/                       judgment pack (read-only mount, pinned tree)
  chief/                      instructions.jsonl, standing-orders.md, ...
  agents/<name>/              handoff.md, runs.json, worklog/<date>.md
  ledger/decisions/<date>/    one file per agent per day
  ledger/verdicts/<date>/     owner only
```

- Each agent's own directory is mounted read-write; everything else read-only.
  The chief gets read-only access to every superagent's directory, so it can
  answer "what is everyone doing" without waking anyone.
- The host broker commits and pushes the directories on a timer and when a job
  ends. Agents never hold the credential for this repository.
- The owner chief has its own small state repository (`swarm-owner-state/`:
  the owner's instructions, open relays, handoff) and read-only access to each
  chief's `handoff.md` and open questions, nothing else.
- Workers have no memory beyond their job. What they learn goes into their
  report; if it should change how future work is done, the superagent turns it
  into a pack proposal.

#### Memory is also an attack surface

A note written while reading a hostile issue survives the session that wrote
it. Three guards:

- the pack, which steers every agent, is read-only to all agents;
- a chief's instruction files accept only operator messages from its own
  `#<p>-chief`, never text quoted from GitHub, another room or another
  project's chief;
- every memory file is plain text in git, so an operator can read and revert
  what an agent remembered.

## Communication over Matrix

This builds on Koushi's "agents on their own Matrix accounts" plan
([shinaoka/koushi-matrix#2140](https://github.com/shinaoka/koushi-matrix/issues/2140),
epic #2124, canon #2125). In that plan Koushi Core keeps each agent's verified
session and encryption keys, decides when the agent is woken, and pushes a wake
row over a local IPC socket to a thin plugin inside the agent's harness. An agent
is woken by every DM message, by an `m.mentions` mention elsewhere, or by every
message in a room the owner set to `all`, always only from a sender on its
allow-list.

### Rooms

Every project's rooms start with its prefix (`t4a`, `koushi`, `sir`) and sit in
one Matrix space per project. Two rooms belong to the swarm as a whole.

| Room | Members | Who is woken |
| --- | --- | --- |
| `#swarm-owner` | the owner, owner chief | owner chief, by every message from the owner |
| `#swarm-chiefs` | owner chief, every chief | owner chief, by every message (room set to `all`) |
| `#swarm-hosts` | every broker, owner chief, the owner | a broker, by a `pause` / `resume` / `stop` mention from the owner chief or the owner |
| `#<p>-chief` | the project's operators, its chief | the chief, by every message from an operator (room set to `all`) |
| `#<p>-status` | the chief, the project's superagents, operators (read) | the chief, by every message (room set to `all`) |
| `#<p>-<repo>` | the chief, that repository's superagent, operators (read) | the superagent, by a mention from the chief |
| `#<p>-host-<name>` | that host's slots and broker, the project's superagents, operators (read) | a slot, by a mention from a superagent (one thread per job) |

The number of rooms is fixed by the setup, not by the amount of work: **3 for
the swarm, and per project 2 + one per superagent + one per host it uses**. In
the example of "Projects and the infrastructure" that is 3 + (2+5+3) +
(2+1+3) + (2+1+3) = 25 rooms. Jobs are threads, so a thousand jobs add no rooms.

All rooms are invite-only, encrypted, and do not federate unless a project has
operators on other servers (see "The homeserver"). A person accepts every
invite for an agent account; agents cannot join rooms by themselves (#2124).

### Operators: humans speak only in `#<p>-chief`

Each project has a short list of **operators**: its maintainers, chosen by the
project's owner. Each uses their own Matrix account, on the owner's homeserver
or another server such as matrix.org. A person can be
an operator of several projects. The owner of the infrastructure additionally
speaks to the owner chief in `#swarm-owner`; that room gives no authority over
a project's work beyond relaying and pausing (see "Projects and the
infrastructure").

- **One entry point per project.** Operators give instructions only in their
  project's `#<p>-chief`. The
  chief's allow-list is the operator list, and the room is set to `all`, so every
  operator message wakes it. The chief turns instructions into mentions of
  superagents.
- **Every other room is read-only for people.** Operators are members so they
  can watch, but they are on no other agent's allow-list: a message from a person
  in `#<p>-<repo>` or a host room wakes nobody. Agents therefore have exactly one
  source of human authority to reason about, and a stray message cannot start
  work.
- **Who said what.** The chief records each instruction with the operator who
  gave it and the date, word for word, as the current fleet does for approvals.
- **Conflicts.** If two operators' instructions conflict, the chief does not
  pick one. It asks in `#<p>-chief`, and the project's owner decides.
- **Decisions that need a human stay on GitHub.** `human-approve-required`,
  releases and accepted designs are decided by a maintainer of that repository on
  GitHub, as today. An operator's word in Matrix starts the work, but does not
  replace that record.
- **Emergency stop.** An operator says "stop <repo>" or "stop all" to the chief
  (all of that project). The owner can say "stop all" to the owner chief, which
  pauses every project through the brokers. If an agent itself is the problem,
  the owner stops jobs or a whole host with the host broker's command line.
- Adding or removing an operator is a project-owner action: the account is
  created or
  invited or removed and the operator list is changed in the chief's
  profile.

### Job messages: thread and tag

A job's messages carry two things, and they do different jobs:

| | Thread | Tag, e.g. `[tenferro-rs#2704]` |
| --- | --- | --- |
| What it is | Matrix thread whose root is the assignment message | text at the start of every message |
| What it is for | grouping on screen | identifying the job |
| Who relies on it | people reading | agents, and people when threads fail |
| Required | yes, when sending works | always |

Rules:

1. The superagent opens a job by posting the assignment in the host room. That
   message is the thread root, and it starts with the tag.
2. Every later message about the job, from anyone, goes into that thread **and**
   starts with the same tag.
3. Agents identify a job by its tag (and the broker's job id), never by which
   thread a message sits in.
4. If a thread reply fails, the sender posts the same message in the main
   timeline with the tag, instead of retrying forever.

The tag is needed because threads are not reliable everywhere yet. Element X
shows threads only with its Labs setting on (as of 2026-11), and even then a
thread reply can fail. Clients without thread support show thread messages as
ordinary replies in the main timeline, where the tag is what keeps jobs apart.
A scheduled job without an issue uses its profile and date, for example
`[triage tenferro-rs 2026-11-28]`.

### No reply loops

A Matrix reply carries the replied-to sender in `m.mentions`, so two agents that
may wake each other loop. Koushi's default allow-list already excludes agent
accounts for this reason. The swarm needs agents to wake each other, so it uses
a direction instead:

- The chief may wake a superagent: the chief is on each superagent's allow-list.
- A superagent never wakes the chief by mention. It reports by posting to
  `#<p>-status` with an empty `m.mentions`; the chief is woken because that room
  is set to `all` for it.
- Superagents are not on each other's allow-lists. Cross-repository work goes
  through the chief.
- One level up, the same direction: the owner chief may mention a chief in
  `#swarm-chiefs`; a chief posts there without mentions, and the owner chief is
  woken because the room is set to `all` for it. Chiefs are not on each other's
  allow-lists.

This needs one thing Koushi does not yet promise: a send or reply tool that lets
the caller set `m.mentions` explicitly, so that replying in a thread does not
mention the original sender. Until it exists, superagents post to
`#<p>-status` as new messages, not replies. A per-room hop budget in Core (for
example, at most N wakes of one account per room per 10 minutes) would be a
second guard; that is also a request to Koushi.

### The homeserver

The swarm uses the owner's existing homeserver, which federates with the rest
of Matrix (matrix.org and others). That brings two things: operators keep their
own accounts, on any server, and there is no second server to run. It also
means the agents' accounts can be reached from outside, so the design closes
that off and turns end-to-end encryption on.

**Keeping outsiders away from agents**

- The owner creates the agent accounts as admin; there is no open registration
  for them.
- Rooms with agents are created with `m.federate: false`, so they exist only on
  the owner's server, unless the project has operators on other servers. Then
  only the rooms those operators need (at least `#<p>-chief`) federate.
- Invites and DMs from other servers to agent accounts are refused by the
  homeserver's invite policy (for Synapse, a spam-checker module); a person
  accepts every invite for an agent account anyway (#2124).
- Koushi wakes an agent only for senders on its allow-list, so a message from
  anyone else never starts work.

**End-to-end encryption is on** in every swarm room.

- Every agent account sets up cross-signing at its first sign-in. The owner
  verifies each agent account once from their own account: 20 verifications in
  the example, once.
- Each agent account's recovery key is kept offline by the owner, not on any
  host; it is needed only when a host's Koushi store is lost.
- Brokers act only on requests from verified devices (see "How they talk"),
  so a leaked access token alone cannot launch jobs.
- Koushi keeps the keys in its store; on a headless Linux host where that store
  key lives matters again (Koushi #2109, see "Requests to Koushi").

What it costs: the homeserver's database is no longer an audit log, and admin
tools cannot read rooms. The record is in the operators' own clients and in
each Koushi host's local history. The rules stay:

- **No secret ever goes into a Matrix message**, from a person or an agent.
- Code under embargo (a security fix before disclosure) is not discussed in
  rooms that federate.

### What stays on GitHub

Matrix carries coordination: instructions, reports, escalations. GitHub stays
the record for code: issues, pull requests, reviews, the `ai-ready`,
`human-approve-required`, `xreview:*` labels and the hold-is-a-draft rule. A
decision made in Matrix that matters later is copied to the issue or pull
request it concerns.

## Networks: no VPN

| Traffic | Examples | Path |
| --- | --- | --- |
| **Control** | launch and stop requests, instructions, reports | Matrix, over HTTPS to the owner's homeserver; authenticated by sender and verified device |
| **Data** | image pulls, package caches and mirrors | the LAN, plain HTTP to the management machine |
| **State** | pushes to the state repositories | git over SSH to the management machine; only the brokers hold the key |

Nothing needs a VPN, a private CA or client certificates:

- integrity of data does not depend on the network: every host pulls images by
  digest and checks the image signature (cosign), so a tampered byte on the LAN
  is rejected, not run;
- pulls need no authentication; pushes to the registry need the build
  credential, which only the image build job holds;
- nothing that carries authority crosses the plain LAN unauthenticated: control
  is Matrix, state is SSH;
- a machine outside the LAN pulls the same signed images from a public mirror
  (GHCR), checked the same way, and talks to everything else through Matrix.

## The management machine

One machine on the LAN runs the shared services and no agents:

| Service | Why it is here |
| --- | --- |
| container registry (`registry:2` or Zot) and a pull-through cache for upstream images | hosts pull at LAN speed, and the swarm keeps working when GHCR or Docker Hub is slow or down |
| the image builds | a 15 GB image is built next to the registry and never uploaded over the internet |
| package caches and mirrors (crates, PyPI, Julia packages) | builds inside jobs fetch from the LAN; the egress proxy's build allow-list shrinks to these mirrors plus a few upstreams |
| Forgejo, for the state repositories | memory stays on the LAN; nothing private goes to GitHub |
| backups of all of the above | |

The code stays on GitHub: reviews, CI and the merge broker are built around it,
and moving to a self-hosted forge would gain nothing. GitLab is not needed; the
pieces above are each small.

The management machine is the root of trust for every agent's tools and
memory, so it is treated like one:

- no agent runs on it, and no agent can push to its registry or to another
  agent's state;
- only the owner administers it; its firewall lets agent hosts reach only the
  registry, the mirrors and SSH for the brokers;
- it is backed up, and a host can be rebuilt from it.


## Security

### Threat model

Every agent reads untrusted text: issues and comments from anyone, pull requests
from outside the organization, web pages, CI logs, and Matrix messages. We
assume that some of it will contain instructions aimed at the agent, and that
sooner or later an agent will follow them. The design goal is that an agent that
has been taken over can do little harm:

- it cannot read any long-lived secret (GitHub tokens, provider API keys, Matrix
  session tokens and keys, the crates.io token, SSH keys);
- it can write only to the repository and branch it was given;
- it cannot merge, release or change repository settings unless a check outside
  the agent agrees;
- it can reach only the hosts its role needs.

The three conditions that together make an agent dangerous are access to
private data, exposure to untrusted content, and a way to send data out
([the "lethal trifecta"](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/)).
Workers always have the second, so the design removes the first (no secrets
inside) and narrows the third (deny-by-default egress).

**Workers need the container more than residents do.** A resident mostly reads
GitHub and Matrix and talks to the LLM. A worker checks out code that may come
from outside the organization, runs `cargo build` (with every dependency's
`build.rs`), `pip install`, test suites and benchmarks, and reads arbitrary web
pages. That is arbitrary code execution by design, not only prompt injection.
So every job runs in a container, and a fresh one per task, thrown away at the
end; no worker runs on the bare host, including on the benchmark and GPU
machines.

### Confine every agent in a container: yes, but Docker alone is not the boundary

A plain container that mounts `~/.ssh` or has open egress bounds almost nothing.
The boundary is the combination below, and the container is only its first
layer.

```mermaid
flowchart LR
  subgraph Box["Agent container (no secrets)"]
    A["claude / pi / codex<br/>bypass permissions"]
    WT[("worktree<br/>bind mount")]
    SOCK["Koushi IPC socket<br/>(one profile)"]
  end
  subgraph Host["Host (holds every secret)"]
    EP["Egress proxy<br/>allow-list, logs"]
    LP["LLM proxy<br/>adds provider key"]
    GP["GitHub proxy<br/>adds App token,<br/>checks repo/branch/op"]
    MB["Merge broker<br/>checks superagent rules"]
    KC["Koushi Core<br/>Matrix sessions, keys"]
  end
  A --> EP --> Internet[("allowed hosts:<br/>crates.io, PyPI, Julia pkg, ...")]
  A --> LP --> LLM[("Anthropic, DeepSeek, ...")]
  A --> GP --> GH[("GitHub")]
  A --> MB --> GH
  A --- SOCK --- KC --> HS[("Matrix homeserver")]
```

**1. Isolation layer.** Anthropic's
[secure-deployment guide](https://code.claude.com/docs/en/agent-sdk/secure-deployment)
rates plain Docker as "setup dependent" and gVisor or a VM as strong, because a
container shares the host kernel. Proposal:

- Linux hosts: rootless Docker (as in
  [`rules/docker/rootless.md`](https://github.com/tensor4all/tensor4all-agent-rules/blob/main/rules/docker/rootless.md))
  with the gVisor runtime `runsc` as the default for every agent. gVisor's
  `nvproxy` supports CUDA, so the GPU host can use it too; measure first, and if
  a GPU or benchmark workload does not work under gVisor, run that one role
  under `runc` with the same no-secrets and no-egress rules.
- macOS (the laptop): Docker Desktop, or Docker Sandboxes, which runs each agent
  in its own microVM with only the workspace mounted
  ([Docker blog, 2026-01](https://www.docker.com/blog/docker-sandboxes-run-claude-code-and-other-coding-agents-unsupervised-but-safely/)).
- Every container: non-root user, all capabilities dropped,
  `no-new-privileges`, read-only root filesystem with a `tmpfs` for scratch,
  memory/CPU/PID limits, and `--cpuset-cpus` on hosts that also benchmark.

**2. Filesystem.** Mount only the task's worktree, read-write. Never the home
directory, `~/.ssh`, `~/.config`, `~/.cargo/credentials*`, `~/.git-credentials`,
`.env` files, or the Docker socket. Package caches (`~/.cargo/registry`,
`~/.julia`, pip/uv) live in a named volume per repository, not one shared
writable cache, so one poisoned task cannot plant code for every other
repository.

**3. Network.** The container has no route to the internet. Its only exits are
the host proxies, reached over Unix sockets or an internal Docker network:

- **Egress proxy**: an allow-list per role, logging every request. A build role
  gets package registries and toolchain mirrors only. A research role gets
  general web reads but no GitHub write access (see "Roles" below). Within an
  allow-list an agent can still send data to an allowed host, so the list stays
  short.
- **LLM proxy**: Claude Code reaches it through `ANTHROPIC_BASE_URL`, pi and
  Codex through their provider base URL settings. The proxy adds the API key of
  the job's project (see "LLM credentials").
- **GitHub proxy** (git smart HTTP and the REST/GraphQL API): the container gets
  a per-task placeholder credential. The proxy checks the placeholder, the
  repository, the operation and, for pushes, the branch, then adds a real token.
  This is the pattern Anthropic uses for Claude Code on the web
  ([engineering post](https://www.anthropic.com/engineering/claude-code-sandboxing)).

**4. Credentials stay on the host.**

| Secret | Where it lives | How an agent uses it |
| --- | --- | --- |
| GitHub | a GitHub App private key on the host; the App is installed by each project's organisation on its own repositories; the proxy mints installation tokens (valid 1 hour) scoped to one repository of the job's project | through the GitHub proxy only |
| LLM provider keys | host proxy configuration, one key per project and role | through the LLM proxy only |
| Matrix session, E2EE keys | Koushi Core (macOS Keychain; Linux per Koushi's open decision) | through the Koushi IPC socket, bound to one profile and one account |
| crates.io token | the owner's laptop only, as today | never |
| SSH keys | the owner's laptop only | never |

The Koushi IPC socket is mounted into the container. It is authenticated and
profile-bound, so it lets the container act only as its own Matrix account, and
Koushi never hands a session token or key to the client. That is the property
the swarm relies on.

**5. Consequential actions go through brokers that enforce the rules in code.**
Today "only the orchestrator merges" is enforced by GitHub rulesets plus a human
account on the laptop. With superagents merging, the rule moves into a **merge
broker** on the host: the superagent asks it to merge pull request N at head SHA
S, and the broker re-reads the pull request and merges only if the rules in
`superagent.md` hold (not a draft; no `human-approve-required`; `xreview:done`
for that SHA by a different provider; a `Model:` line; CI green; no review or
steering comment newer than the last review). The superagent's GitHub identity
cannot merge on its own; only the broker's can. Releases and repository settings
are not exposed to any agent.

Starting jobs works the same way through the host broker (see "Host brokers"):
no agent has the Docker socket, and the caller cannot
choose mounts, network or credentials.

### LLM credentials

The provider key never enters a container: the container gets a placeholder and
the LLM proxy's socket, and the proxy, which knows which container a socket
belongs to, checks the model, budget and rate for that profile and then adds the
real key. A taken-over agent can spend its budget, but cannot take the key
away.

- **API keys only.** Every agent, resident or job, uses an API key held by the
  proxy. Subscription logins (Claude Pro or Max OAuth) are not used by the
  swarm. With a subscription login the OAuth token sits in the client, so it
  would be inside the container; Anthropic's terms reserve subscription OAuth
  for ordinary use of its own applications, forbid routing it through other
  tools or intermediating it, and assume ordinary, individual usage, which a
  fleet of unattended parallel agents is not; and all agents would share one
  person's usage limit. Third-party harnesses such as pi must not use a Claude
  subscription at all.
- **One key per project and role**, each in its own Claude Console workspace
  with a spend limit, so a runaway or taken-over agent can exhaust one budget,
  not all. Keys are rotated on a schedule; a host rebuild rotates its keys.
- **Paid from the plan where possible.** Max, Ultra and Team plans include
  monthly API credits used through the API key of a linked Console
  organisation (Anthropic help centre, 2026-10), which fits this design
  exactly.
- People keep using their own subscription in Claude Code by hand, as before.
- For Codex with a ChatGPT plan the same question has not been checked against
  OpenAI's terms; until it is, Codex in the swarm uses an API key too.


### Capability sets

The `github` and `egress` fields of a profile name one of these sets.

| Set | GitHub (through proxy) | Egress | Matrix |
| --- | --- | --- | --- |
| owner chief | none | none beyond LLM | `#swarm-owner`, `#swarm-chiefs`; broker `pause`/`stop` only |
| chief | read its project's repositories, comment | none beyond LLM | its project's rooms |
| superagent | its repositories: issues, labels, PR comments, draft/ready; merge through broker | none beyond LLM | its room, `#<p>-status` |
| impl | push to `agent/<issue>-*` branches, open PRs, in one repository | build allow-list | its slot, the host room |
| review | read, comment, add `xreview:done` | build allow-list | its slot, the host room |
| bench | read; push to the benchmark data branch | build allow-list | its slot, the host room |
| research | read-only, no push | web reads, logged | its slot, the host room |
| triage | one repository: labels, comments, close an issue that a merged PR closes | none | its slot, the host room |

The chief and superagents need no egress beyond the LLM proxy: anything that
needs the web or a build is a job.

### What the container does not solve

- An agent can still damage what it is allowed to touch: a bad push to its own
  branch, a misleading comment, a wrong label. Review and the merge broker are
  what catch that.
- Data the agent can read inside the sandbox (the repository, other agents'
  messages in its rooms) can leave through an allowed host. Keep private
  repositories and private rooms away from research roles.
- An agent can still use what the proxies let it use: spend its project's LLM
  budget, or send what it read to the LLM provider. Budgets and rate limits per
  key bound the first; the second goes only to the provider.

## The agent image

One image family, built on the management machine, signed, pinned by digest,
rebuilt weekly, and pulled from the LAN registry.

| Image | Contents | Where |
| --- | --- | --- |
| `swarm-agent-base` | Ubuntu 24.04, git, `gh`, build tools, Julia (juliaup), Python with `uv`; Rust toolchains from each repository's `rust-toolchain.toml` installed on demand into the cache volume | everywhere |
| `swarm-agent-cpu` | base plus PyTorch (CPU), JAX (CPU), the reference libraries the tests compare against | mini PCs, the laptop |
| `swarm-agent-cuda` | base plus the CUDA runtime, PyTorch and JAX with CUDA | GPU hosts only |

Harnesses (Claude Code, pi, Codex, the Koushi plugins) are in every variant at
pinned versions.

**Layers are ordered by how often they change**, so the weekly rebuild moves
little data:

```text
OS and build tools          rarely       ┐
CUDA runtime (cuda only)    rarely       │ shared, gigabytes, pulled once
Python, PyTorch, JAX        monthly      ┘
reference libraries         monthly
harnesses (claude, pi, ...) weekly       ← most rebuilds touch only these, megabytes
```

A host pulls an image once; every job then starts from the local copy, so a
job never waits for a download. Only changed layers are pulled after a rebuild.

**Per-job downloads are the bigger cost**, not the image: crates, Python
packages and Julia packages. They come from the management machine's mirrors,
and each host keeps a cache volume per project and repository. A job gets the
cache through an overlay, and only the cache-refresh job writes the lower layer,
so one poisoned job cannot plant a package for the next.

The image is the only way tools change. Agents no longer run `claude update`,
`pi update` or `pip install` against the open internet; the weekly rebuild does
that, and its diff (versions, digests) is the place to review supply-chain
changes.


## Build order and cutover

We go to the end state in one step, without running the old orchestrator and
the swarm side by side, and without an interim herdr-based broker.

**Prerequisites (Koushi).** Agent accounts with the wake feed and the IPC
(Release 1: #2125, #2126, #2130–#2132), the pi and Codex plugins (Release 2:
#2127, #2128; DeepSeek Harness #2129 if we use it), the Linux headless daemon
(Release 3: #2109), and the requests in "Requests to Koushi" below. Until these
land, the current fleet keeps running unchanged.

**Build, in this order, while the current fleet keeps running:**

0. The management machine: registry, package caches, Forgejo for the state
   repositories, and its backups.
1. The agent image family and its weekly rebuild.
2. The host proxies (egress, LLM, GitHub) with one Console key per project and
   role, and the GitHub App installed on each project's organisation.
3. The host broker: profiles, slots, requests over Matrix, the host state
   event, exclusive leases and quiet checks.
4. The merge broker, enforcing `superagent.md`.
5. Matrix: the owner chief, chief, superagent, slot and broker accounts on the
   owner's homeserver, signed in on their Koushi hosts and verified by the
   owner; the invite policy; the encrypted, unfederated rooms and allow-lists.

Each piece is tested on its own against a disposable repository and a
throwaway homeserver before the cutover; nothing above touches the live repositories.

Projects move one at a time: tensor4all first, then Koushi and sparse-ir.
Each project's move is one cutover day.

**Cutover (one day per project).** Stop the orchestrator's scheduled rounds
for the project. Let running herdr agents finish or stop them, and write their state into the issues and pull
requests they were on. Revoke the personal GitHub tokens and provider keys on
the agent machines, and remove the agents' GitHub account's write access in
favour of the App. Start the project's chief and superagents. The new superagents
derive their state from GitHub, so no ledger has to be migrated.

**Rollback.** Keep the old orchestrator's instructions and the herdr setup on
disk for a few weeks. Rolling back means re-issuing tokens, which is the point:
the old setup is the one that holds secrets on the hosts.

## Requests to Koushi

Most of what the swarm needs is already in the #2124 plan. The rest is filed in
shinaoka/koushi-matrix and listed on the umbrella #2140:

1. **Explicit `m.mentions` on send and reply** (#2154), so an agent can reply without
   waking the sender (see "No reply loops").
2. **A wake budget per account and room** (#2155) in Core, as a loop guard independent
   of agent behaviour.
3. **The IPC socket inside a container** (#2156): a per-profile socket path that can be
   bind-mounted, and a check that the socket works across the Docker Desktop VM
   boundary on macOS and under gVisor on Linux.
4. **Per-profile send restrictions** (#2157): a profile may send only in the rooms its
   role names, so a taken-over superagent cannot post elsewhere as its account.
   For worker slots, which are shared by all projects, the restriction must be
   settable per job by the broker: a job may send only in its project's host
   room.
5. **A device display name set at sign-in** (#2158) (`initial_device_display_name`),
   chosen by the operator who signs the account in, so every agent device
   follows the `swarm:<host>:<account>` pattern (see "One Matrix device per
   account, reused forever").
6. **The sender's device trust in each wake row** (#2159), so a broker can refuse a
   request that does not come from a verified device.
7. **Room state from the IPC** (#2160): a broker must set and read its
   `org.swarm.host` state event, and a superagent must read it.
8. **Agent accounts with end-to-end encryption on a headless host**: cross-signing
   set up at first sign-in, verification by the owner from another account, and
   the store key on a headless Linux host (added to #2109), which matters fully again.
9. The open decision already recorded in #2140 about cursor acknowledgement for
   the push subscription (#2132).

## Open decisions

1. The split of repositories among superagents, and which patrols are jobs of
   their own from the start (issue triage is the first candidate).
2. The invite policy on the owner's homeserver: which module or setting
   refuses remote invites and DMs to agent accounts.
3. Whether the chief runs on the laptop (as today) or on a Linux host under the
   headless daemon.
4. gVisor for GPU and benchmark roles, or `runc` with the other layers only.
   Decide after measuring.
5. ~~How Claude Code authenticates inside a container.~~ Decided: API keys held
   by the LLM proxy, never subscription logins (see "LLM credentials"). Still
   open: the same check for OpenAI's terms if Codex is used with a ChatGPT plan.
6. Whether review workers may add `xreview:done` themselves (as the rules say
   today) or the merge broker verifies the review comment instead of trusting
   the label.
7. Which machine is the management machine, and how it is backed up.

## References

- Anthropic, [Securely deploying AI agents](https://code.claude.com/docs/en/agent-sdk/secure-deployment):
  isolation options, credential-injecting proxy, egress only through the proxy,
  mounts to avoid.
- Anthropic, [Making Claude Code more secure and autonomous with sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing):
  filesystem and network isolation, the git proxy with a scoped credential.
- Anthropic, [Claude Code sandbox environments](https://code.claude.com/docs/en/sandbox-environments):
  the reference dev container with a default-deny firewall.
- Docker, [Docker Sandboxes](https://www.docker.com/blog/docker-sandboxes-run-claude-code-and-other-coding-agents-unsupervised-but-safely/):
  one microVM per agent, only the workspace mounted.
- S. Willison, [The lethal trifecta for AI agents](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/).
- Koushi, [Umbrella: AI agents on their own Matrix accounts](https://github.com/shinaoka/koushi-matrix/issues/2140).
- Anthropic, [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance):
  subscription OAuth is for ordinary use of Anthropic's own applications;
  products and agent infrastructure use API keys.
- Anthropic, [Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan):
  monthly API credits on Max, Ultra and Team plans, used through a linked
  Console organisation's API key.
