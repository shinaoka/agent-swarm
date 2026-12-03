# Setting a swarm up from zero

This is the operational guide: the order to build things in, the files each program reads, and the mistakes that cost
the most time. The design behind it is [design.md](design.md); this file is how to put it on machines. Every value is a
placeholder (`example.org`, `/PATH/TO`, `@owner`, `org/repo`): substitute your own.

The shape it builds:

| what | where | what it holds |
| --- | --- | --- |
| Tuwunel (Matrix homeserver) | the superagent's machine, `127.0.0.1:8008` | every conversation; federation, registration and encryption off |
| superagent | the same machine | plans, hands work to leads, starts workers, reports to the owner |
| one lead per repository group | the same machine | its own ledger, memory and work room; asks for workers |
| dispatcher | the same machine | the only holder of the worker machines' SSH keys; checks `dispatch.toml` |
| `agentd` | each worker machine | keeps the workers' CLIs in tmux; prepares slots |

## 0. Prerequisites

- The server machine: Node 22.13+, `git`, `tmux`, `gh` (logged in), and a Tuwunel build (see
  [../deploy/matrix/README.md](../deploy/matrix/README.md); 2.1.0 serves simplified sliding sync, which the owner's
  client needs).
- Worker machines: Linux, reachable over SSH (a tailnet is the simple way), with `git`, `curl` and no root needed.
- Optional: `pi` (a cheap worker CLI), the `claude` command (logged in; the owner's own subscription).
- A private git repository for the configuration (`project.toml`, `rules/`, `leads/`, ...). It is the source of truth
  the programs read; keep secrets out of it.

## 1. Build the programs

```bash
git clone <this repository> /PATH/TO/agent-swarm
cd /PATH/TO/agent-swarm && npm ci && npm run build
npm link                       # superagent, agentd, worker-runner, matrix-tools on the PATH
command -v superagent agentd worker-runner
```

## 2. The Matrix server

1. **Configure Tuwunel.** One `[global.appservice.<id>]` block per resident program (the superagent and each lead),
   each with its own port and its own token pair. A registration must own its program's user and (for the superagent)
   the worker slots:

   ```toml
   [global]
   server_name   = "example.org"            # cannot change later
   database_path = "/PATH/TO/swarm/matrix/db"
   [global.http.listen]
   address = ["127.0.0.1"]
   port    = 8008
   [global.federation]
   enable = false
   [global.registration]
   enable = false
   [global.encryption]
   allow = false

   [global.appservice.agent-swarm-superagent]
   url = "http://127.0.0.1:9010"
   as_token = "<32 random bytes as hex>"
   hs_token = "<32 random bytes as hex>"
   sender_localpart = "superagent"
   [[global.appservice.agent-swarm-superagent.users]]
   exclusive = true
   regex = '^@superagent:example\.org$'
   [[global.appservice.agent-swarm-superagent.users]]
   exclusive = true
   regex = '^@[^:]+-w[0-9]+:example\.org$'   # the worker slots
   ```

2. **Keep the tokens out of the configuration**: one `env.<name>` file per program, mode 0600, with `AS_TOKEN=` and
   `HS_TOKEN=`. The server's `tuwunel.toml` holds them too, so it is private as well.
3. **Create the owner** (the first account is the server administrator). The command prints the password once:

   ```bash
   TUWUNEL=/PATH/TO/tuwunel
   $TUWUNEL --config /PATH/TO/swarm/matrix/tuwunel.toml --execute "users create_user owner" --execute "server shutdown"
   ```

   Registration stays closed: the owner is the only human account, and the agents are appservice users.
4. **Run it under the service manager** (launchd on macOS: `deploy/matrix/tuwunel.plist`; systemd: `tuwunel.service`),
   so it restarts and starts at boot. Keep the machine awake.
5. **HTTPS inside the tailnet** (optional but the owner's phone needs it): `tailscale serve --bg --https=8448
   http://127.0.0.1:8008`; the agents that run on the same machine use `http://127.0.0.1:8008` directly.
6. **The rooms.** As the owner, create `#sir` with the superagent only, and one work room per lead with the superagent
   and that lead (the owner reads them). Join the appservice users to their rooms through their registrations:

   ```bash
   curl -X POST "http://127.0.0.1:8008/_matrix/client/v3/join/$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=""))' "$ROOM")?user_id=@superagent:example.org" \
        -H "authorization: Bearer $SA_AS_TOKEN" -H 'content-type: application/json' -d '{}'
   ```

   A room of exactly two people needs no mention (the transport wakes the other member); anywhere else, mention
   whoever must be woken.

## 3. The configuration repository

```text
project.toml          name, purpose, repositories, models, matrix rooms, appservice, budget
rules/                persona, work rules, projects; rules/facts/shared/ is copied into every slot
leads/<name>.toml     repos, upstream, model, askers, user_id, listen, work_room
machines.toml         the superagent's inventory: machine -> kinds, slots
dispatch.toml         what the dispatcher checks: machines, kinds, slots, callers, lead repos
workers.toml          the worker kinds' commands (one per worker machine, `~/.config/agentd/workers.toml`)
```

- `project.repositories` must contain **every** repository a lead owns (a lead's file names a subset).
- `rules/` is read into **every** prompt: keep it short (a few hundred lines). Put long documents in a separate
  directory and have the agents read them with `config_read`; put only what every worker must know into
  `rules/facts/shared/`.
- `dispatch.toml [matrix].homeserver_url` must be the URL **the worker machines** reach (the tailnet HTTPS one, not
  `127.0.0.1`); `facts_dir` is the path the workers see (the directory `agentd prepare` copies from).
- A kind is (a CLI) × (a machine): define `[kind.pi-<machine>]`, `[kind.claude-sonnet-<machine>]`, ... each with its
  own slots. A slot belongs to one kind and is the worker's name, its account's localpart and its directory.
- `max_concurrent` per kind is the concurrency limit; the superagent chooses the machine, the kind and the slot.

## 4. The resident programs

Run four kinds of process on the server machine: the dispatcher, the superagent, and one lead per `leads/*.toml`.

```bash
# the dispatcher: holds the worker machines' SSH keys; reads dispatch.toml
AS_TOKEN=$(...) superagent --dispatcher --config /PATH/TO/config --state /PATH/TO/state/dispatcher

# the superagent
AS_TOKEN=... HS_TOKEN=... OLLAMA_API_KEY=... superagent --config /PATH/TO/config \
  --memory /PATH/TO/memory/superagent --state /PATH/TO/state/superagent --dispatcher-dir /PATH/TO/state/dispatcher

# a lead
AS_TOKEN=... HS_TOKEN=... superagent --role lead --lead <name> --config /PATH/TO/config \
  --memory /PATH/TO/memory/lead-<name> --state /PATH/TO/state/lead-<name> --dispatcher-dir /PATH/TO/state/dispatcher
```

- Keep them alive with launchd/systemd (`deploy/superagent.plist`, `deploy/launchd/` in an operations repository), and
  give the operations repository a small restart helper that **waits for an idle run** before restarting: a restart kills
  the run answering at that moment, and the owner sees a silence even though the message is replayed afterwards (see
  `deploy/bin/restart-swarm.sh` in the reference operations repository, and "Restart, stop" in its runbook).
- Write a small launcher that sources the env files **with `set -a`**: a variable sourced without it is a shell
  variable, not an exported one, and the program starts with "the environment variable AS_TOKEN is not set".
- The dispatcher creates `callers/<caller>.secret` when it starts; start it first.
- Give the leads `askers` (the superagent) and their `work_room`, and the superagent its `[matrix].work_room` or the
  leads' own rooms (`matrix_send room "work"` resolves them).

## 5. Worker machines

For each machine, without root if possible:

1. **Node 22 and tmux**: `micromamba create -p ~/opt/swarm -c conda-forge tmux nodejs=22` (micromamba itself needs no
   root: `curl -Ls https://micro.mamba.pm/api/micromamba/linux-64/latest | tar -xj bin/micromamba`).
2. **The built programs**: copy `dist/`, `package.json`, `package-lock.json` and `npm ci --omit=dev` in a directory
   (no dev dependencies are needed at runtime).
3. **The CLIs**: `npm i -g --prefix ~/.local <pi package>` for `pi`; install `claude` the usual way (it must be logged
   in; on Linux its credentials are in `~/.claude/`, on macOS in the keychain).
4. **Wrappers** in `~/.local/bin`: `agentd` and `worker-runner` that run the copied `dist/` with the local node, and
   `agentd-serve` that reads the model key from a 0600 file, puts `~/.local/bin` on the PATH, and runs
   `agentd serve-ssh`. `agentd serve-ssh` reads `SSH_ORIGINAL_COMMAND`, which is how the dispatcher's SSH key reaches
   `agentd` without a login shell.
5. **`~/.config/agentd/workers.toml`**: the machine's kinds, e.g. `[kind.pi-<machine>]` with the runner command
   (`worker-runner --cli pi --provider ... --api-key-env ...`), `cwd = "~/projects/workers/{name}"`, and
   `[kind.claude-sonnet-<machine>]` with `--cli claude --command /home/<user>/.local/bin/claude ... -- --model sonnet`.
   `agentd check` validates it.
6. **The model key** for a `pi` worker: the runner holds it and starts a localhost proxy for the worker (the worker
   never sees it); put it in the environment `agentd` starts with, not in a file of the slot.
7. **The facts**: sync `rules/facts/shared/` to the path `dispatch.toml facts_dir` names on that machine.
8. **The dispatcher's key**: a dedicated key, its `authorized_keys` line restricted to
   `command="/home/<user>/.local/bin/agentd-serve",no-pty,no-port-forwarding ...`. Add the SSH alias
   (`swarm-<machine>`) to the dispatcher's `~/.ssh/config`. Test it: `ssh swarm-<machine> "list --json"` prints `[]`.

## 6. The first run

1. `curl -s http://127.0.0.1:8008/_matrix/client/versions` answers; each appservice port answers 401 to `/_matrix/app/v1/ping`.
2. In `#sir`, send a short message (a room of two: no mention needed). The superagent answers at the top level.
3. In a lead's work room, ask the lead for something; it plans, posts a `worker_request`, the dispatch lane starts a
   worker, the worker's answer appears in the job thread, the lead reports, the superagent checks and tells the owner.
4. `worker_report` posts the worker list from the program (one bullet each), without a model run.

## 7. Mistakes that cost the most time

- **A sourced env file without `set -a`** — the program starts with an empty `AS_TOKEN`. Put `set -a` before the
  `.` and `set +a` after it.
- **The slot does not say where the clone is.** `agentd prepare` writes `AGENTS.md` naming each clone and its
  directory; without it a worker looks for the repository on GitHub and reports "not found".
- **A worker's denial note must say what was refused, not that the kind lacks the tool.** A compound command
  (`a && b`) is refused as a whole when one part is outside the allowed patterns; the note says so.
- **A room of two needs no mention**, and the program takes the owner's mention off there: a pill is noise, and the
  mention is not what wakes the agent.
- **Markdown tables need the HTML form.** The transport attaches `format: org.matrix.custom.html` and
  `formatted_body` for tables, code, lists and headings; without it the client shows the pipes. Even so, keep human
  messages to short bullets.
- **One step, one request, one worker.** A request's identity is (lead, step): the lead's program does not post a
  second one while one is open or a worker serves the step, the superagent's program answers a duplicate itself, and
  the dispatcher refuses a second live worker for the same step. Related issues are one step and one PR.
- **The dispatch lane only starts and answers workers.** A run woken by the owner has no `worker_spawn` /
  `dispatch_answer` tool, so it answers instead of disappearing into dispatch work. Give `tool_calls_per_message`
  enough room for the dispatch runs (a dozen or more spawns and answers per message is normal).
- **The owner's answer guarantee counts any send**: an acknowledgement can settle an owner message, so a run that
  only acknowledges leaves silence. The prompt says to answer a short question in one message.
- **Back up the Matrix database** (stop the server, copy `matrix/db`). The memories are local git repositories; copy
  them too.

## 8. Where the other documents are

- [design.md](design.md) — the specification: roles, matrices, ledgers, schedules, dispatch, security.
- [../deploy/matrix/README.md](../deploy/matrix/README.md) — the homeserver in detail (build, first start, HTTPS,
  the checks to run by hand).
- [reports/](reports/) — what a real run looks like, and what broke.
