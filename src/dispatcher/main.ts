import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { AppserviceMatrix } from "../matrix/appservice.js";
import { GhCli, setOwnerToken } from "../github.js";
import { appCredentialsFromEnv } from "../gh-app-prime.js";
import { installationToken } from "../gh-app.js";
import { namespaceRegexes, reEscape, serverNameOf } from "../matrix/wake.js";
import { Agentd } from "./agentd.js";
import { AppserviceSlots } from "./appservice-owner.js";
import { DispatchAudit } from "./audit.js";
import { loadDispatch, type DispatchConfig } from "./config.js";
import { Dispatcher, type RunnerSetup } from "./dispatcher.js";
import { OwnerClient, type OwnerPort } from "./koushi-owner.js";
import { declareProcess } from "./process.js";
import { DispatcherServer } from "./server.js";
import { Approvals, WorkerBook } from "./state.js";

export const defaultDispatcherState = (home = homedir()) => join(home, ".local", "state", "agent-swarm", "dispatcher");


/**
 * Who makes a slot's account usable: Koushi's owner surface, or (`[matrix]` in dispatch.toml) the superagent's appservice
 * registration, in which case a worker starts under the runner and the dispatcher needs the as_token.
 */
export function buildOwner(cfg: DispatchConfig, stateDir: string, env: NodeJS.ProcessEnv = process.env): { owner: OwnerPort; runner?: RunnerSetup } {
  if (!cfg.matrix) return { owner: new OwnerClient({ ownerDir: cfg.koushiOwnerDir! }) };
  const m = cfg.matrix;
  const asToken = env[m.asTokenEnv];
  if (!asToken) throw new Error(`dispatch.toml [matrix]: the environment variable ${m.asTokenEnv} (the superagent's as_token) is not set`);
  // The client half of the superagent's registration only: it never listens, and nothing it is sent is read.
  const as = new AppserviceMatrix({
    homeserverUrl: m.homeserverUrl, userId: m.userId, asToken, hsToken: randomBytes(16).toString("hex"), namespaces: [reEscape(m.userId), namespaceRegexes(serverNameOf(m.userId)).workers],
    listen: { host: "127.0.0.1", port: 0 }, stateDir, filter: { check: () => ({ ok: false, reason: "client only" }), allowed: () => ({ ok: false, reason: "client only" }) },
  });
  const slots = new AppserviceSlots({ as, homeserverUrl: m.homeserverUrl, superagentId: m.userId });
  mkdirSync(join(stateDir, "runner"), { recursive: true, mode: 0o700 });
  return { owner: slots, runner: { homeserverUrl: m.homeserverUrl, superagent: m.userId, openJob: (room, body, mentions) => slots.openJob(room, body, mentions), noteInThread: (room, root, body, mentions) => slots.noteInThread(room, root, body, mentions), wake: m.wake } };
}

/** `superagent --dispatcher --config <dir> [--state <dir>] [--approve kind:name | --check]`. */
export async function dispatcherMain(o: { configDir: string; stateDir?: string; approve?: string; check?: boolean; file?: string }): Promise<void> {
  declareProcess("dispatcher");
  const stateDir = o.stateDir ?? defaultDispatcherState();
  const file = o.file ?? join(o.configDir, "dispatch.toml");
  const cfg = loadDispatch(file);   // a broken file stops the program here
  if (o.approve) {
    const [kind, name, ...rest] = o.approve.split(":");
    if (!kind || !name || rest.length) throw new Error("--approve takes kind:name, for example advisor:koushi");
    if (!cfg.kinds[kind]) throw new Error(`--approve: unknown kind ${kind}`);
    console.log(new Approvals(stateDir).issue(kind, name));
    console.error(`approval for ${kind} ${name}, valid 24 hours, once: give the token above to the superagent in Matrix.`);
    return;
  }
  if (o.check) {
    console.log(`dispatch.toml ok: callers ${Object.keys(cfg.callers).join(", ")}; kinds ${Object.keys(cfg.kinds).join(", ")}; machines ${Object.keys(cfg.machines).join(", ")}`);
    return;
  }
  const { owner, runner } = buildOwner(cfg, stateDir);
  // The owner's message is in the lead's own transcripts (`<state>/lead-<name>/threads/*.jsonl`); the dispatcher reads the
  // file to see what a done `owner_confirms` step actually confirmed (#152), since it has no Matrix account of its own.
  const ownerMessage = (lead: string, eventId: string): string | undefined => {
    const mem = cfg.leads[lead]?.memory;
    if (!mem) return undefined;
    const dir = join(dirname(mem), "..", "state", basename(mem), "threads");
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".jsonl")) continue;
        for (const l of readFileSync(join(dir, f), "utf8").split("\n")) {
          if (!l.includes(eventId)) continue;
          try { const e = JSON.parse(l); if (e.eventId === eventId && typeof e.body === "string") return e.body; } catch { /* a line being written */ }
        }
      }
    } catch { /* no transcripts: the token path stays */ }
    return undefined;
  };
  // #165: the dispatcher reads the repository's open PRs to refuse a second worker for an issue that already has one.
  const gh = new GhCli(60_000, undefined, { logPath: join(stateDir, "gh-calls.jsonl"), agent: "dispatcher" });
  const agentd = new Agentd({ machines: cfg.machines });
  const d = new Dispatcher({
    cfg, owner, ...(runner ? { runner } : {}), agentd, book: new WorkerBook(stateDir), approvals: new Approvals(stateDir), ownerMessage, gh,
    // A worker that vanished is written to the audit with its lead and step: the lead reads it in its stall check (`worker_gone`)
    // and the superagent's dispatch run sees it in `dispatch.jsonl`, so neither has to poll the table to find out (#123).
    onEnded: (w) => console.error(`[dispatcher] worker ${w.name} (${w.lead ?? "no lead"} ${w.step ?? ""}) ended without a finish: its session was gone`),
    // #242/#243: the request a spawn answers, so the model family it asks for is enforced (the request book is the
    // superagent's, in this state dir; the lane passes the request's id to worker_spawn).
    requestOf: (id) => {
      try {
        const book = JSON.parse(readFileSync(join(stateDir, "worker-requests.json"), "utf8")) as { requests?: Array<{ id: string; kind: string; model?: string }> } | Array<{ id: string; kind: string; model?: string }>;
        const list = Array.isArray(book) ? book : book.requests ?? [];
        const r = list.find((x) => x.id === id);
        return r ? { kind: r.kind, ...(r.model ? { model: r.model } : {}) } : undefined;
      } catch { return undefined; }
    },
  });
  const server = new DispatcherServer({ dir: stateDir, callers: Object.keys(cfg.callers), handler: d.handle, audit: new DispatchAudit(join(stateDir, "dispatch.jsonl")) });
  await server.start();
  const swept = await d.recover();
  if (swept.length) console.error(`[dispatcher] revoked ${swept.length} profile(s) no worker owned`);
  console.error(`[dispatcher] listening on ${join(stateDir, "dispatcher.sock")}; callers' secrets in ${join(stateDir, "callers")}`);
  // #166: the GitHub App's installation tokens, minted here (the key stays on the Mac) and written to every machine, where
  // the slot's `gh` wrapper uses the one for the repository's owner. Refreshed every 20 minutes; a token lasts an hour.
  const appOwners = [...new Set(Object.values(cfg.leads).flatMap((l) => [...l.repos, ...l.upstream]).map((r) => r.split("/")[0]))];
  const pushTokens = async () => {
    let creds;
    try { creds = appCredentialsFromEnv(process.env); } catch (e) { console.error(`[dispatcher] GitHub App: ${(e as Error).message}`); return; }
    if (!creds) return;
    const tokens: Record<string, string> = {};
    for (const owner of appOwners) {
      try { const t = await installationToken(creds, owner); if (t) { tokens[owner] = t; setOwnerToken(owner, t); } }
      catch (e) {
        // #232: a failed mint must not overwrite the token already on the hosts (it is not in `tokens`, so the files keep
        // their last good value) — say so, with the reason, so a 401 has a trail on the dispatcher side.
        console.error(`[dispatcher] GitHub App: ${owner}: mint failed (${(e as Error).message.slice(0, 160)}); the hosts keep their previous token, which expires an hour after its own mint`);
      }
    }
    if (!Object.keys(tokens).length) { console.error("[dispatcher] GitHub App: no installation token was minted this round; nothing was pushed"); return; }
    for (const m of Object.keys(cfg.machines)) {
      await agentd.putTokens?.(m, tokens).catch((e) => console.error(`[dispatcher] tokens on ${m}: ${(e as Error).message.slice(0, 120)}`));
    }
  };
  void pushTokens();
  const tokenTimer = setInterval(() => void pushTokens(), 20 * 60_000);
  tokenTimer.unref?.();
  const quit = async () => { clearInterval(tokenTimer); await server.stop(); process.exit(0); };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
}
