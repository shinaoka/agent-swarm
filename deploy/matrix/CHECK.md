# Checklist: the project's Matrix server, by hand

Run this once on the real machine before the swarm depends on the server, and again after a Tuwunel upgrade. Nothing in
the test suite touches a real server; this is where that is checked. Tick the boxes; write down what is wrong, with the
Tuwunel version (`tuwunel --version`) and the Koushi build.

If Part 1 fails in a way that cannot be lived with, Synapse is the fallback (it serves MSC4186 natively). The Koushi
long-poll path (`matrix.backend = "koushi"`) keeps working on the old server until you switch.

## 0. Before you start

- [ ] The server runs under launchd / systemd and answers locally: `curl -s http://127.0.0.1:8008/_matrix/client/versions`.
- [ ] `tailscale serve status` shows `https://<machine>.<tailnet>.ts.net` forwarding to `127.0.0.1:8008`, and the same
      `curl` against that name works from your phone's network (tailnet on) and **fails** with the tailnet off.
- [ ] Federation is off: `curl -s https://<machine>.<tailnet>.ts.net/_matrix/federation/v1/version` does not answer (or is
      refused); the config has `[global.federation] enable = false`, `[global.registration] enable = false`.
- [ ] The server advertises sliding sync: `curl -s .../_matrix/client/versions` lists the unstable feature
      `org.matrix.simplified_msc3575` as true (or the version your Koushi build asks for).
- [ ] You can sign in to Koushi with the owner's account against the tailnet URL.

## 1. Koushi against the server

Use two accounts if you can (the owner, and a throwaway second user made from the admin room) so unread counts and
leaving can be seen from both sides. Write the result next to each line.

- [ ] **Room list.** Create three rooms (one with a long name, one with 200 short messages, one empty). All appear in
      Koushi's room list, in a sensible order, within a few seconds; restart Koushi: the same list.
- [ ] **Spaces.** Create a space, add two of the rooms. The space shows its children; a room outside it stays at the
      top level; removing a child updates the list.
- [ ] **Threads.** In `#sir` write a message, reply in a thread from Koushi, reply from the second account. The thread
      list shows it; the thread summary (count, last reply) updates live; a second thread on another message is separate.
- [ ] **Mentions.** Mention the second account with a pill. Its client shows a highlight/mention badge; a message with
      no mention does not. An edit of a mention does not highlight again.
- [ ] **Unread counts.** Send five messages as the second account; the owner's room shows 5. Read them in Koushi: the
      count goes to 0 **and stays 0 after a restart of Koushi and after the second account writes nothing new**
      (Tuwunel issue [#109](https://github.com/matrix-construct/tuwunel/issues/109), unread counts wrong or not
      clearing). Repeat for a thread (the thread's own count, not only the room's). Result: ______
- [ ] **Leaving rooms.** Leave a room from Koushi. It disappears from the list, and **does not come back** after a
      restart of Koushi, after the second account writes in it, or after the server restarts (Tuwunel issue
      [#350](https://github.com/matrix-construct/tuwunel/issues/350), rooms reappearing after a leave). Also leave an
      invite without joining it. Result: ______
- [ ] **Reconnect.** Turn the tailnet off for a minute in the middle of a message burst and turn it on: Koushi catches up
      with no gap and no duplicate.

If #109 or #350 shows up, note the Tuwunel version and whether a newer release fixes it (see the issues) before
deciding on Synapse.

## 2. The appservice

Set up as in [README.md](README.md) ("First start"): registrations for the superagent and one lead, tokens in the
services' environment, `backend = "appservice"`, the programs started with `--matrix appservice` (or the configuration).
Keep `tail -f` on the programs' logs and on `~/.local/state/agent-swarm/<project>/appservice/`.

- [ ] **Registration.** `!admin appservices list` shows both. The programs log `listening on 127.0.0.1:<port>`; the server
      log shows no failed pushes.
- [ ] **Invite and join.** Invite `@superagent:example.org` to a new room as the owner: the program logs nothing about
      ignoring it and the user appears as a member (the programs join on an invite from a sender on their list). An
      invite from a throwaway second user is logged as ignored, and it does not join.
- [ ] **Pushes arrive.** In `#sir`, as the owner, send "@superagent ping" with a real mention pill. The program receives a
      transaction (the file `appservice/<user>.jsonl` gains a `"t":"m"` line and a `"t":"txn"` line) and the superagent
      answers in the thread. Then send the same text **without** the pill (typed by hand): nothing is recorded and
      nothing answers. A reply to the superagent's message without a mention does not wake it either.
- [ ] **Who may wake whom.** From the throwaway second user, mention the superagent: the log says
      `dropped ... not on the list`, no run starts. Mention the lead as the superagent's user (use the lead's room);
      the lead answers.
- [ ] **Wake budget.** With `wake_max = 3` set temporarily, have the lead (or a test account named `@lead-test:...`) mention
      the superagent five times in a minute: three runs, then `wake budget exhausted` in the log. The owner is never limited.
- [ ] **Sends.** The superagent's reply carries explicit `m.mentions` (view source of the event in the client: the owner
      is in `m.mentions.user_ids`; a reply that mentions nobody has `"user_ids": []`), is in the thread, and shows
      `@owner...` at the start of the text.
- [ ] **No encryption.** `!admin rooms info <room>` (or the client's room settings) shows no encryption in `#sir` and
      in a room made with `createRoom`.
- [ ] **A restart replays missed events.** Stop the superagent program. As the owner send two mentions of it. Look at the
      server log: pushes fail and are retried. Start the program. Both messages arrive (the log says nothing was
      dropped), each is answered **once**, and the answers are in order. Restart the program again with nothing new: no
      message is answered a second time (the transaction ids are in `appservice/<user>.jsonl`, the daemon's cursor in
      `~/.local/state/agent-swarm/<project>/`). Also: kill -9 the program in the middle of a run, start it, and check
      that the unanswered message is answered (the daemon's cursor had not passed it).
- [ ] **Server restart.** Restart Tuwunel while the program runs; the next mention still arrives without restarting
      the program.
- [ ] **Mention-to-run time.** Send ten mentions, one by one, a minute apart, to a quiet superagent. Each run's log in
      the memory (`log/<date>/run-*.md`) has `mention-to-run: <n> ms`. Read them:
      `grep -h mention-to-run <memory>/log/*/*.md | sort -t: -k2 -n`. The design expects the push path to be short
      (the program is on the same machine as the server): note the median and the worst: ______ ms / ______ ms. A value of
      seconds means the push is delayed (server) or the lane was busy (program); a replayed event after a restart shows
      the downtime, which is correct.
- [ ] **Namespace queries.** `curl -H "Authorization: Bearer $HS_TOKEN" http://127.0.0.1:9010/_matrix/app/v1/users/@mac1-w1:example.org`
      returns `{}` and `.../users/@someone:example.org` returns 404.

## 3. Decide

- [ ] Both parts pass: switch every program to `backend = "appservice"`, stop using the Koushi long-poll, and delete
      nothing else (the adapter stays behind the same port).
- [ ] Something fails: file or find the upstream issue, record the version here, and either wait for the fix or try
      Synapse with the same registration files (the YAML is the same).
