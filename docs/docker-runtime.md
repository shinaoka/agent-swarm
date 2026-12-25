# The docker runtime for workers (#164)

A worker normally runs in a tmux session on its host. On the hosts where one kill took every worker's tree with it (evo,
`user@1000`), a kind can instead run **in its own container**, so a stopped worker costs only that worker.

## Selecting it

`~/.config/agentd/workers.toml` on the host, per kind:

```toml
[kind."pi-docker"]
command = ["~/projects/agent-swarm-goal/deploy/bin/pi-worker.sh"]
runtime = "docker"
image   = "ghcr.io/…/agent-swarm-worker:2026-12-25"   # private; the CLIs are baked in at pinned versions
mounts  = [
  "~/.kache:~/.kache",              # kache store and socket dir, same absolute path
  "~/.cargo/registry:~/.cargo/registry",
  "~/.cargo/git:~/.cargo/git",
  "~/.config/agentd/oauth/pi:/oauth/pi:ro",   # the host's own login, never copied between hosts
]
cpus    = "6"
memory  = "24g"
```

The default is tmux: a host that does not say `runtime = "docker"` behaves exactly as before.

## The rules that make it work

- **The slot is mounted at its own absolute path**, `~/projects/workers/<slot>`. kache's host daemon deletes a `target/`
  whose workspace path it does not recognise, and a container client only hits the cache when the paths match. The same
  holds for the kache store and the cargo registry: the same absolute path on both sides, or the cache never hits.
- **One container per task, not per turn.** The runner lives inside it for the whole job, so `--resume` by conversation id
  keeps working across turns; the container's own filesystem dies with it.
- **Credentials are the host's, mounted.** A directory, never a single file (a CLI that rewrites its token by renaming would
  leave the host with the stale inode). claude gets a long-lived `CLAUDE_CODE_OAUTH_TOKEN` from a read-only file;
  agy and pi OAuth get a read-write directory of their own; API keys stay behind `src/runner/keyproxy.ts`.
- **`docker logs` is the terminal.** `agentd tail` reads the container's log, which is what it already reads for a dead tmux
  worker; no second tmux server inside the container.
- **Limits per kind** (`cpus`, `memory`), so one worker cannot take the host's slice with it.

## Operations

- The image is **private** (`tensor4all/docker-images` stays public for the base only): claude and agy are not
  redistributable. Auto-update is off (`DISABLE_AUTOUPDATER=1` for claude; agy's updater disabled in the image); updating a
  CLI is rebuilding the top layer and replacing workers.
- No `-C target-cpu=native` (the tensor4all rule: kernels must not depend on the build host).
- `agentd list` covers tmux sessions; a docker kind's slot is visible through `agentd tail <slot>` and the dispatcher's table.

## Not containerized

The Mac workers, primerose (A100, shared, Slurm controller) and evo2 (Slurm bench host) stay tmux workers. Jobs on evo2 and
primerose build where they run and take a commit, not files (kache is host local).
