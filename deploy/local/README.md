# The whole thing on one Mac

The owner, the superagent, one lead, the dispatcher, `agentd` and the workers, on one machine, against a local Tuwunel
that listens on `127.0.0.1` only (server name `localhost`). Everything here uses placeholders (`example-org/example-repo`,
`@owner:localhost`); put your own repository and model in the files you copy.

**Status.** Checked against a real Tuwunel 2.1.0: `npm run e2e` (see the README's "E2E") runs the same flow on localhost
(a fresh database, the appservice registrations of `examples/local/tuwunel.toml`, an owner made by registration token, rooms
and DMs made through the client API, the agents joining through their registrations) with the real `agentd`, dispatcher,
tmux and worker runner; only the models, the worker CLI and GitHub are fake. Step 3's `--execute "users create_user owner"`
was run by hand too. What the end-to-end test cannot check is your real `claude` and your real model: the first run with
those is yours, and [`../matrix/CHECK.md`](../matrix/CHECK.md) is what to look at when something does not behave.

What runs where, in one tmux server of its own (`tmux -L swarm`):

| window | program | listens |
| --- | --- | --- |
| `matrix` | Tuwunel | `127.0.0.1:8008` |
| `dispatcher` | `superagent --dispatcher` | a Unix socket in `~/.local/state/agent-swarm/dispatcher/` |
| `superagent` | `superagent` | `127.0.0.1:9010` (the server's pushes) |
| `lead-a` | `superagent --role lead --lead lead-a` | `127.0.0.1:9011` |
| (separate tmux server `agentd`) | one `worker-runner` per job, started by `agentd` | nothing: it long-polls the server |

## 0. What you need

- Node 22.13 or newer, `git`, `tmux`, `jq`, `openssl`, `curl`; the `gh` command-line client logged in (the agents read GitHub through it).
- The real `claude` command, logged in. A shell alias does not count: find the program with `command -v claude` in a shell
  that has no alias (or `type -a claude`) and keep the path.
- A model key for the agents, e.g. `ANTHROPIC_API_KEY` (see `models.superagent` in `project.toml`).
- Tuwunel built at `~/.local/src/tuwunel/target/release/tuwunel` (build instructions: [`../matrix/README.md`](../matrix/README.md)).

```bash
SRC=~/projects/agent-swarm                      # this repository
TUWUNEL=~/.local/src/tuwunel/target/release/tuwunel
SWARM=~/swarm                                   # everything this guide creates, apart from ~/projects/workers and agentd's own state
$TUWUNEL --version
```

## 1. Build and install the programs

```bash
cd $SRC && npm ci && npm run build
npm link                                        # puts superagent, agentd and worker-runner on the PATH
command -v superagent agentd worker-runner      # all three must be found
```

## 2. Directories and tokens

Two registrations, so four tokens. Each program reads its two from the environment, never from a configuration file
(Tuwunel's own file holds them, so it is private too).

```bash
umask 077
mkdir -p $SWARM/matrix/db $SWARM/config
for who in superagent lead-a; do
  printf 'AS_TOKEN=%s\nHS_TOKEN=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > $SWARM/env.$who
done
chmod 600 $SWARM/env.*
```

`env.superagent` is read by the superagent and by the dispatcher (which needs the superagent's `as_token` to register and
log in the worker slots); `env.lead-a` only by the lead.

## 3. Tuwunel

```bash
cd $SRC/examples/local
. $SWARM/env.superagent; SA_AS=$AS_TOKEN; SA_HS=$HS_TOKEN
. $SWARM/env.lead-a;     LA_AS=$AS_TOKEN; LA_HS=$HS_TOKEN
sed -e "s|/PATH/TO/HOME|$HOME|" \
    -e "s|REPLACE_WITH_SUPERAGENT_AS_TOKEN|$SA_AS|" -e "s|REPLACE_WITH_SUPERAGENT_HS_TOKEN|$SA_HS|" \
    -e "s|REPLACE_WITH_LEAD_A_AS_TOKEN|$LA_AS|"     -e "s|REPLACE_WITH_LEAD_A_HS_TOKEN|$LA_HS|" \
    tuwunel.toml > $SWARM/matrix/tuwunel.toml
unset AS_TOKEN HS_TOKEN SA_AS SA_HS LA_AS LA_HS

# the owner's account (the first account is the server's administrator); the password is printed once
$TUWUNEL --config $SWARM/matrix/tuwunel.toml --execute "users create_user owner" --execute "server shutdown"

tmux -L swarm new-session -d -s swarm -n matrix "$TUWUNEL --config $SWARM/matrix/tuwunel.toml"
sleep 3; curl -s http://127.0.0.1:8008/_matrix/client/versions | jq -c .versions
```

The registrations are inline in `tuwunel.toml` (`[global.appservice.<id>]`), so there is no admin-room step. The superagent's
registration owns `@superagent:localhost` and the worker slots (`@[^:]+-w[0-9]+:localhost`), the lead's owns `@lead-a:localhost`;
the server pushes to the ports the programs listen on.

## 4. The rooms

Put the owner's password in `PW` (it was printed in step 3), then create `#sir` (the owner, the superagent and the lead)
and the lead's work room (the lead and the superagent, with the owner to read it). The agents' accounts join as themselves
through their registrations, so no program has to be running yet.

```bash
HS=http://127.0.0.1:8008
OWNER_TOKEN=$(curl -s $HS/_matrix/client/v3/login -H 'content-type: application/json' \
  -d "{\"type\":\"m.login.password\",\"identifier\":{\"type\":\"m.id.user\",\"user\":\"owner\"},\"password\":\"$PW\"}" | jq -r .access_token)
mkroom() {   # name, invitees as a JSON list
  curl -s -X POST $HS/_matrix/client/v3/createRoom -H "authorization: Bearer $OWNER_TOKEN" -H 'content-type: application/json' \
    -d "{\"name\":\"$1\",\"preset\":\"private_chat\",\"invite\":$2,\"creation_content\":{\"m.federate\":false}}" | jq -r .room_id
}
SIR=$(mkroom sir '["@superagent:localhost","@lead-a:localhost"]')
WORK=$(mkroom sir-lead-a '["@superagent:localhost","@lead-a:localhost"]')
echo "SIR=$SIR WORK=$WORK"

. $SWARM/env.superagent; SA_AS=$AS_TOKEN; . $SWARM/env.lead-a; LA_AS=$AS_TOKEN
join() {     # room, user, that user's registration's as_token
  curl -s -X POST "$HS/_matrix/client/v3/join/$(jq -rn --arg r "$1" '$r|@uri')?user_id=$2" -H "authorization: Bearer $3" -H 'content-type: application/json' -d '{}' | jq -c .
}
for r in $SIR $WORK; do join $r @superagent:localhost $SA_AS; join $r @lead-a:localhost $LA_AS; done
unset AS_TOKEN HS_TOKEN SA_AS LA_AS
```

Each `join` prints `{"room_id":"..."}`. No end-to-end encryption, no federation: the rooms are created that way.
A room id from Tuwunel 2.x looks like `!3QmK9ZbYSsIJqTc76plSOksYGyMa4LU5acQ4Lpat0hQ`: **no `:localhost` part** (room version 12).
The placeholders `!SIR_ROOM_ID:localhost` in the example files are replaced whole, by `sed` in step 5.

## 5. The configuration directory

A private git repository of its own (rules, kinds and the three files from `examples/local`). The two room ids go in
as the files are copied.

```bash
CONF=$SWARM/config
mkdir -p $CONF/leads $CONF/schedules
cp -R $SRC/examples/config/rules $SRC/examples/config/subagents $CONF/
cd $SRC/examples/local
sed "s|!SIR_ROOM_ID:localhost|$SIR|" project.toml > $CONF/project.toml
sed "s|!WORK_ROOM_ID:localhost|$WORK|" leads/lead-a.toml > $CONF/leads/lead-a.toml
sed "s|!WORK_ROOM_ID:localhost|$WORK|" dispatch.toml > $CONF/dispatch.toml
cp machines.toml $CONF/
( cd $CONF && git init -q && git add -A && git -c user.name=owner -c user.email=owner@localhost commit -qm "local configuration" )
$EDITOR $CONF/project.toml $CONF/leads/lead-a.toml    # your repository, your model, in `repositories`, `repos` and `model`
$EDITOR $CONF/dispatch.toml                            # the same repository in [lead.lead-a] repos
```

Check what you wrote, before anything runs:

```bash
cd $SRC
superagent --config $CONF --memory $SWARM/example-project-memory --check
superagent --config $CONF --role lead --lead lead-a --check
superagent --dispatcher --config $CONF --check
```

## 6. `agentd` on this Mac

```bash
mkdir -p ~/.config/agentd
sed "s|/PATH/TO/claude|$(command -v claude)|" $SRC/examples/local/workers.toml > ~/.config/agentd/workers.toml
agentd check                                  # ok: claude
```

The slots' directories are `~/projects/workers/here-w1` and `here-w2`; `agentd prepare` empties and clones into them for
each job (clones come from GitHub through your own git credentials: a private repository needs them).

## 7. Start it

Each program in a window of the `swarm` tmux server, with its own environment.

```bash
tmux -L swarm new-window -d -n dispatcher "set -a; . $SWARM/env.superagent; set +a; superagent --dispatcher --config $CONF"
sleep 2
tmux -L swarm new-window -d -n superagent "set -a; . $SWARM/env.superagent; set +a; superagent --config $CONF --memory $SWARM/example-project-memory --dispatcher-dir ~/.local/state/agent-swarm/dispatcher"
tmux -L swarm new-window -d -n lead-a "set -a; . $SWARM/env.lead-a; set +a; superagent --config $CONF --role lead --lead lead-a"
tmux -L swarm list-windows
```

The windows inherit this shell's `ANTHROPIC_API_KEY` and `PATH`. The superagent's memory is created on first start; the lead's is
`$SWARM/example-project-lead-lead-a` (next to the configuration directory, the convention the lead's refusal to use the
superagent's memory relies on: keep the superagent's memory at `<project>-memory` there too, as above, or name it with
`--superagent-memory`). Look at a window with `tmux -L swarm attach -t swarm:superagent` (detach with `ctrl-b d`).

## 8. Try it

As the owner, from the shell (a client such as Koushi or Element pointed at `http://127.0.0.1:8008` does the same):

```bash
say() {   # room, body, then the ids to mention (m.mentions is what wakes an agent; the text alone does not)
  local room=$1 body=$2; shift 2
  curl -s -X PUT "$HS/_matrix/client/v3/rooms/$(jq -rn --arg r "$room" '$r|@uri')/send/m.room.message/$(uuidgen)" \
    -H "authorization: Bearer $OWNER_TOKEN" -H 'content-type: application/json' \
    -d "$(jq -n --arg b "$body" --args '{msgtype:"m.text",body:$b,"m.mentions":{user_ids:$ARGS.positional}}' "$@")" | jq -c .
}
say $SIR "@superagent:localhost please have lead-a look at the open issues of example-org/example-repo" @superagent:localhost
```

What should happen, and where to see it:

1. the superagent acknowledges in `#sir`, plans, and asks lead-a (a message mentioning `@lead-a:localhost`);
2. lead-a plans in its own ledger and asks for a worker (`dispatch-input: worker-request ...`, mentioning the superagent);
3. the superagent's dispatch lane starts one: `here-w1` is registered, joined to `#sir-lead-a`, a thread opens there with the
   brief, `agentd list` shows `here-w1` running (`agentd tail here-w1` shows the runner's log), and lead-a is told in `#sir`;
4. the worker's answer appears in the job thread of `#sir-lead-a` and wakes lead-a, which reports in `#sir`.

```bash
read_room() {   # the last messages of a room: sender and body
  curl -s "$HS/_matrix/client/v3/rooms/$(jq -rn --arg r "$1" '$r|@uri')/messages?dir=b&limit=${2:-10}" -H "authorization: Bearer $OWNER_TOKEN" \
    | jq -r '.chunk | reverse[] | select(.type=="m.room.message") | "\(.sender)  \(.content.body | gsub("\n";" / ") | .[0:160])"'
}
read_room $SIR; read_room $WORK
agentd list; ls ~/.local/state/agent-swarm/dispatcher; tail -3 ~/.local/state/agent-swarm/dispatcher/dispatch.jsonl
```

**A direct message to the lead.** Create a room of exactly the owner and lead-a (a DM is found by its two members, not by a
flag), and write in it without a mention:

```bash
DM=$(curl -s -X POST $HS/_matrix/client/v3/createRoom -H "authorization: Bearer $OWNER_TOKEN" -H 'content-type: application/json' \
  -d '{"is_direct":true,"preset":"trusted_private_chat","invite":["@lead-a:localhost"],"creation_content":{"m.federate":false}}' | jq -r .room_id)
sleep 2; say $DM "what is the state of the flaky test?"
sleep 20; read_room $DM
```

lead-a accepts the invite (only the owner's DM invites are accepted), answers in the DM, and records the request as an owner
instruction in its own memory and ledger.

## Stop, and start again

```bash
tmux -L swarm kill-server                       # the programs; their state is on disk and they pick up where they were
agentd list                                     # workers keep running in their own tmux server until `agentd kill <name>`
tmux -L agentd kill-server                      # all of them
```

Tuwunel's data is in `$SWARM/matrix/db`; stop it before copying the directory. To start over, remove `$SWARM`,
`~/.local/state/agent-swarm`, `~/projects/workers` and the memories next to the configuration, and begin at step 2 (a new
`server_name` or a wiped database is the only way to forget the accounts).

## Tuwunel 2.1.0: what was met

- Room ids have no server part (room version 12). `dispatch.toml` once required `!id:server` and refused the work room; fixed.
- `--execute "users create_user owner" --execute "server shutdown"` creates the account (the first account is the administrator)
  and prints a generated password once. Registration over the client API instead: `registration.enable = true` with
  `registration.token`; `POST /register` answers 401 with a `m.login.registration_token` flow, and the second POST carries
  `auth: {type, token, session}`.
- Inline `[global.appservice.<id>]` tables work, and each registration's `as_token` must differ: a duplicate stops the whole
  appservice service at startup ("Duplicate as_token"), which looks like the server running but pushing nothing.
- The `sender_localpart` account (`@superagent`, `@lead-a`) exists from the start (`register` answers `M_USER_IN_USE`);
  slot accounts are made with `m.login.application_service` registration and then log in the same way (no password).
- Appservice joins with `?user_id=` work before any program runs; a push to a port nobody listens on is logged as a warning
  by the server and delivered again once the program listens (a restarted superagent got what it missed within seconds).
- The server needs about 1.5 s to start (RocksDB); `/_matrix/client/versions` answers when it is ready.

## If something does not work

| what you see | look at |
| --- | --- |
| step 3's `curl` prints nothing | the `matrix` window (`tmux -L swarm attach -t swarm:matrix`): a wrong key in `tuwunel.toml` stops the server; compare with `tuwunel-example.toml` of your build |
| a program says an environment variable is not set | step 7: the window loads `env.superagent` / `env.lead-a` itself |
| the superagent never reacts to the owner | the message has no `m.mentions` naming `@superagent:localhost` (`say` adds it); the superagent's window logs `dropped ... from ...` for a sender it ignores |
| the lead never joins or answers | `join` printed an error in step 4: the registration's `regex` or `sender_localpart`, or the `listen` port, does not match `tuwunel.toml` |
| `worker_spawn` is refused | the reason is in the answer in `#sir` and in `dispatch.jsonl`: `runner_needs_lead` (the `[lead.<name>]` block lacks `room` or `user`), `runner_remote_machine` (the machine is not `local = true`), `prepare_failed` (clone credentials, disk) |
| the worker starts and says nothing | `agentd tail here-w1`: the runner's log (`token refused` is a login problem, `dropped ... not allowed` a sender that is not the lead or the superagent) |
