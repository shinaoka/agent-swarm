# The project's Matrix server (Tuwunel)

The design ([docs/design.md](../../docs/design.md), "The Matrix server") puts a homeserver on the superagent's machine:
federation off, registration closed, reachable only over Tailscale, no end-to-end encryption. The superagent and the
leads are application services of it; the owner uses Koushi; workers use our channel plugin.

The server is **Tuwunel**, a light Rust homeserver (one binary, embedded database) that serves simplified sliding sync
(MSC4186), which Koushi needs. It publishes no macOS binaries (upstream issue
[matrix-construct/tuwunel#622](https://github.com/matrix-construct/tuwunel/issues/622)), so you build it from source.
Synapse is the fallback if Tuwunel does not pass [CHECK.md](CHECK.md).

Everything here uses placeholders: `example.org`, `/PATH/TO/...`, `REPLACE_WITH_...`. The files were written from the
documentation, then run against a real Tuwunel 2.1.0 by `npm run e2e` (the appservice flow, DMs, a restart; see the README's "E2E"
and "Tuwunel 2.1.0: what was met" in [../local/README.md](../local/README.md)). The Koushi parts and the long-run behaviour (unread counts, leaving
rooms) are not covered by it: [CHECK.md](CHECK.md) is where they are checked by hand.

| File | What |
| --- | --- |
| `tuwunel.example.toml` | server configuration: localhost only, federation off, registration closed, no encryption |
| `appservice-registration.example.yaml` | the superagent's registration (its id and the worker slot accounts) |
| `appservice-registration-lead.example.yaml` | a lead's registration (one per lead) |
| `tuwunel.plist` | launchd (macOS): keeps the server running |
| `tuwunel.service` | systemd user unit (Linux) |
| `CHECK.md` | what the owner runs by hand before relying on it |

## Build from source

You need a recent stable Rust toolchain (`rustup`), a C/C++ compiler, `cmake`, `pkg-config`, and clang/libclang (the
embedded database, RocksDB, is built with the server). Check the build requirements in the source tree's own
documentation for the version you check out: they change.

macOS:

```bash
xcode-select --install                       # compiler and git
brew install rustup-init cmake pkg-config llvm
rustup-init -y && . "$HOME/.cargo/env"
git clone https://github.com/matrix-construct/tuwunel.git /PATH/TO/tuwunel
cd /PATH/TO/tuwunel
git checkout <a release tag>                 # not the moving main branch; write the tag down
cargo build --release                        # long: RocksDB compiles with it
./target/release/tuwunel --version
```

If the build cannot find libclang, set `LIBCLANG_PATH="$(brew --prefix llvm)/lib"`. Build on the machine that runs it:
there is no cross-compiling step to get wrong.

Linux (Debian or Ubuntu names; use your distribution's):

```bash
sudo apt install build-essential cmake pkg-config clang libclang-dev git curl
curl https://sh.rustup.rs -sSf | sh && . "$HOME/.cargo/env"
git clone https://github.com/matrix-construct/tuwunel.git /PATH/TO/tuwunel
cd /PATH/TO/tuwunel && git checkout <a release tag> && cargo build --release
```

On Linux, upstream may also offer release binaries or container images (check its releases page); a binary is fine there if you would rather not build. Update by
checking out the next tag, building, and restarting the service; read the release notes first (the database format
moves forward only), and copy the database directory before.

## Configure

```bash
mkdir -p /PATH/TO/matrix/db
cp tuwunel.example.toml /PATH/TO/matrix/tuwunel.toml    # edit server_name and the paths
```

`server_name` is the part after the colon in every user id. It cannot change later. With federation off it need not be a
domain you own, but nothing may ever need to resolve it: clients are given the server's URL directly (below).

## Keep it running

macOS: copy `tuwunel.plist` to `~/Library/LaunchAgents/`, fix the paths, and

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/tuwunel.plist
launchctl print gui/$(id -u)/org.example.tuwunel | head      # running?
```

The machine must stay up: `sudo pmset -a sleep 0`, and turn on "start up automatically after a power failure". A
LaunchAgent runs while the account is logged in; turn on automatic login for it, or install a LaunchDaemon instead.

Linux: copy `tuwunel.service` to `~/.config/systemd/user/`, fix the paths,
`systemctl --user enable --now tuwunel` and `loginctl enable-linger "$USER"`.

Both restart the server after a crash and start it at boot or login. Neither knows anything about the agents.

## HTTPS inside the tailnet

The server listens on `127.0.0.1:8008` only. `tailscale serve` puts HTTPS in front of it, on the machine's tailnet name,
visible to nobody outside the tailnet (do **not** use `tailscale funnel`):

```bash
tailscale serve --bg 8008           # https://<this-machine>.<your-tailnet>.ts.net  ->  http://127.0.0.1:8008
tailscale serve status
```

(Older clients of the CLI spell it `tailscale serve --bg --https=443 http://127.0.0.1:8008`.) In Koushi and in the
workers' channel plugin the homeserver is that `https://` name. The agents' programs run on the same machine and use
`http://127.0.0.1:8008`: no network, no certificate. HTTPS needs MagicDNS and "HTTPS certificates" enabled in the
tailnet's DNS settings.

Because `tailscale serve` forwards everything on that port, anyone on the tailnet can reach the server's login page:
registration is closed, and tailnet access rules (ACLs) are what limits who is on the tailnet at all.

## First start

1. Start the server (launchd or systemd above). Its log says where it listens.
2. Create the owner's account. Registration is closed, so use the administration commands: stop the server and run
   `tuwunel --config /PATH/TO/matrix/tuwunel.toml --execute "users create_user owner"`, or temporarily set a
   `registration_token` and sign up from Koushi with it, then remove it. The first account becomes the administrator and
   is invited to the admin room. The command was run on 2.1.0 and prints a generated password once. A registration token needs `registration.enable = true` and the
   interactive-auth step `m.login.registration_token`.
3. Make the tokens: `openssl rand -hex 32`, four times (an `as_token` and a `hs_token` for each registration).
4. Register the superagent's registration: the simplest is inline `[global.appservice.<id>]` tables in `tuwunel.toml` (see
   `../../examples/local/tuwunel.toml`; every `as_token` must be different, or the appservice service aborts at startup). Or, in the admin room send `!admin appservices register` followed by the YAML in a
   code block (see `appservice-registration.example.yaml`). Do the same for each lead. `!admin appservices list`
   shows them.
5. Put the tokens where the programs read them, not in the configuration: the environment variables `AS_TOKEN` and
   `HS_TOKEN` of the superagent's service (`deploy/superagent.plist` / `superagent.service`; a lead's service has its own
   pair).
6. In `project.toml` set `[matrix] backend = "appservice"` and the `[matrix.appservice]` block (homeserver URL, the
   superagent's user id, the port from the registration). In a lead's file set `listen` to the lead's port.
   Until this is done, leave `backend = "koushi"`: the Koushi long-poll keeps working.
7. Create `#sir` as the owner (a private room, no encryption, no federation), invite `@superagent:example.org` and
   each lead. The programs join on the invite when the inviter is on their list. Then work through
   [CHECK.md](CHECK.md).

Rooms created by the programs (`AppserviceMatrix.createRoom`) are private, non-federating and have no encryption state.

## Back up

Stop the server (or copy a snapshot), copy `/PATH/TO/matrix/db` with the memories, restart. The database is the full
record of every conversation. The registration tokens are in the services' environment: keep them in the owner's
password manager.
