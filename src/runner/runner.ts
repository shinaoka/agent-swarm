import { WakeBudget } from "../channel/budget.js";
import { MatrixClient, isMessageInThread, mentionsUser, type MatrixEvent } from "../channel/matrix.js";
import { pollRoom } from "../channel/poll.js";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { providerFamily } from "../verdict-provenance.js";
import type { CliAdapter, CliEvent, CliExit, CliProcess } from "./adapter.js";
import type { RunnerConfig } from "./config.js";
import { DEFAULT_MAX_POST_BYTES, splitText } from "./post.js";

export interface RunnerOptions {
  adapter: CliAdapter;
  fetch?: typeof fetch;
  now?: () => number;
  /** One line of the slot's log (stdout of the runner, which `agentd tail` reads). */
  log?: (line: string) => void;
  /** A turn that has not ended after this long is a failure. Default 30 minutes. */
  turnTimeoutMs?: number;
  /** How long a worker waits for a follow-up after its turn's answer before it releases the slot (default five minutes). */
  releaseAfterMs?: number;
  /** A worker that receives no message at all this long after starting releases its slot (default fifteen minutes). */
  idleStartMs?: number;
  /** Where the answered-event ids are kept, so a restarted runner does not deliver a brief twice (#106). */
  stateDir?: string;
  /** A turn that has produced no event for this long is reported as blocked (default ten minutes). */
  stallAfterMs?: number;
  /** A turn that has produced no event for this long is cut, and the slot freed (default twice `stallAfterMs`). */
  stallHardMs?: number;
  maxPostBytes?: number;
  /** #238: what this runner was started with (`--cli`, `--model`), recorded for the verdict line it may post. */
  provenance?: { cli: string; model?: string };
  pollTimeoutMs?: number;
  retryMs?: number;
  maxRetryMs?: number;
}

interface Pending { sender: string; id: string; body: string }

const stderrNote = (x: CliExit) => (x.stderrTail.length ? `\n\nLast lines of its stderr:\n${x.stderrTail.join("\n")}` : "\n\n(it wrote nothing to stderr)");
const describeExit = (x: CliExit) => (x.signal ? `was killed by ${x.signal}` : `exited with code ${x.code}`);

/**
 * Keeps a headless CLI session for one job and reports for it: a mention from an allowed sender is the next turn, the final
 * answer of every turn is posted to the thread, mentioning the lead, and a failure is posted before the runner exits.
 */
export class Runner {
  private readonly matrix: MatrixClient;
  private readonly budget: WakeBudget;
  private readonly allowed: Set<string>;
  private readonly seen = new Set<string>();
  private readonly log: (line: string) => void;
  private readonly queue: Pending[] = [];
  private lastThreadEvent: string;
  private outbox: Promise<unknown> = Promise.resolve();

  constructor(private readonly cfg: RunnerConfig, private readonly o: RunnerOptions) {
    // #227: every line the runner writes (its log is the slot's stdout) goes through the token redaction.
    const sink = o.log ?? (() => {});
    this.log = (line: string) => sink(Runner.redact(line));
    this.matrix = new MatrixClient(cfg, o.fetch);
    // #238: the program, not the worker, records who produces a verdict. The runner knows the CLI and the model it was
    // started with; `kind` and the worker name come from the slot (.agent/kind, the directory name). The file is not a
    // secret: it is what the verdict line quotes.
    // #268: the file is written **always**, and a failure is loud. It used to be skipped when the CLI was unknown (evo-w10
    // then had no file, and the worker's verdict was refused at post time, after the review was spent).
    {
      const slot = basename(process.cwd());
      const kind = (() => { try { return readFileSync(join(process.cwd(), ".agent", "kind"), "utf8").trim() || undefined; } catch { return undefined; } })();
      const cli = o.provenance?.cli ?? "unknown";
      const file = join(process.cwd(), ".agent", "verdict-provenance.json");
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({
          worker: slot, ...(kind ? { kind } : {}), cli, provider: providerFamily(cli, o.provenance?.model ?? ""), model: o.provenance?.model ?? "unknown",
          startedAt: new Date().toISOString(),
        }, null, 2) + "\n", { mode: 0o644 });
        if (!o.provenance?.cli) this.log(`verdict provenance: this runner was started without a CLI name; the file says "unknown" (${file})`);
      } catch (e) {
        this.log(`ERROR: could not write ${file}: ${(e as Error).message}. A verdict posted from this slot will be refused by the merge gate.`);
      }
    }
    this.budget = new WakeBudget(cfg.wakeBudget.max, cfg.wakeBudget.windowSeconds * 1000, o.now);
    this.allowed = new Set(cfg.allowedSenders);
    this.lastThreadEvent = cfg.threadRoot;
    if (this.o.stateDir) {
      try {
        for (const line of readFileSync(this.answeredPath(), "utf8").split("\n")) if (line.trim()) this.seen.add(line.trim());
      } catch (e) { this.log(`no answered-ids file yet (${(e as Error).message.slice(0, 60)})`); }
    }
  }

  /**
   * Where this slot path keeps the ids it answered. The path is hashed in: two slots with the same name in different
   * directories (a test, a second host's checkout) must not share the record, and a slot that keeps its path keeps its
   * answers across a restart (#106).
   */
  private answeredPath(): string {
    const key = createHash("sha256").update(resolve(process.cwd())).digest("hex").slice(0, 12);
    return join(this.o.stateDir!, `answered-${key}-${this.cfg.threadRoot}.jsonl`);
  }

  /**
   * The brief of the turn in flight (#161). A worker whose host kills the user manager and is then respawned starts with
   * no message (the brief was already delivered, and the answered-ids file remembers it), so it waits 15 minutes and is
   * released with the work half-done and nobody told. The text is kept here so a respawn can replay it.
   */
  private resumePath(): string {
    const key = createHash("sha256").update(resolve(process.cwd())).digest("hex").slice(0, 12);
    return join(this.o.stateDir!, `resume-${key}-${this.cfg.threadRoot}.json`);
  }

  /** The decision for one synced event. Exposed for `run`; returns true if it was queued as a turn. */
  private accept(ev: MatrixEvent): boolean {
    if (!isMessageInThread(ev, this.cfg.threadRoot) || this.seen.has(ev.event_id)) return false;
    this.seen.add(ev.event_id);
    // Persist the id with the slot's state: a runner that is restarted (the dispatcher respawns one whose session vanished)
    // would otherwise deliver the job brief a second time, after the worker had already pushed and ended (#106).
    if (this.o.stateDir) {
      try { mkdirSync(this.o.stateDir, { recursive: true }); appendFileSync(this.answeredPath(), `${ev.event_id}\n`); } catch { /* best effort */ }
    }
    if (ev.sender === this.cfg.userId) return false;
    if (!this.allowed.has(ev.sender)) { this.log(`dropped ${ev.event_id}: sender ${ev.sender} not allowed`); return false; }
    this.lastThreadEvent = ev.event_id;
    if (!mentionsUser(ev, this.cfg.userId)) return false;
    // The lead that owns this job is never rate-limited: a correction or a stop is the one message that must arrive, and a
    // dropped one leaves the worker re-running a superseded brief while the lead believes it was told (#115). The budget
    // keeps its purpose for everyone else.
    if (ev.sender !== this.cfg.lead && !this.budget.take(ev.sender)) { this.log(`dropped ${ev.event_id}: wake budget of ${ev.sender} spent`); return false; }
    this.queue.push({ sender: ev.sender, id: ev.event_id, body: String(ev.content?.body ?? "") });
    this.log(`in ${ev.sender} ${ev.event_id}: ${ev.content?.body ?? ""}`);
    return true;
  }

  /**
   * #227: a worker that prints a Matrix token (its own, before the split, or one it found) must not carry it into the job
   * thread or the slot log. Token-shaped strings are redacted here, at the one place the runner writes outward.
   */
  private static redact(text: string): string {
    return String(text ?? "")
      .replace(/syt_[A-Za-z0-9_-]{8,}/g, "syt_[redacted]")
      .replace(/\b(ghs|ghp|github_pat)_[A-Za-z0-9_]{8,}/g, "$1_[redacted]")
      .replace(/(access_token["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/-]{12,}/gi, "$1[redacted]");
  }

  /** Posts `text` into the thread, split if long; only the last part mentions anyone. Never throws: a failed post is logged. */
  private post(text: string, mention: boolean): Promise<unknown> {
    text = Runner.redact(text);
    const send = async () => {
      const max = this.o.maxPostBytes ?? DEFAULT_MAX_POST_BYTES;
      const parts = splitText(text, max - 16);
      let failed: string | undefined;
      const sendPart = async (body: string, mentionIt: boolean): Promise<boolean> => {
        try {
          const id = await this.matrix.sendToThread(body, mentionIt ? [this.cfg.lead] : [], this.lastThreadEvent);
          this.lastThreadEvent = id;
          this.log(`out ${id}${mentionIt ? ` (mentions ${this.cfg.lead})` : ""}: ${body}`);
          return true;
        } catch (e) {
          const msg = (e as Error).message;
          // Matrix refuses an event over 64 KiB. Halve it and try again rather than losing the whole report: a long
          // answer (an audit) is exactly what must not be dropped.
          if (/M_TOO_LARGE|413/.test(msg) && body.length > 2000) {
            for (const half of splitText(body, Math.max(1000, Math.floor(body.length / 2)))) if (!(await sendPart(half, false))) return false;
            return true;
          }
          failed = msg;
          this.log(`post failed: ${msg}`);
          return false;
        }
      };
      for (let i = 0; i < parts.length; i++) {
        const body = parts.length > 1 ? `(${i + 1}/${parts.length}) ${parts[i]}` : parts[i];
        if (!(await sendPart(body, mention && i === parts.length - 1))) break;
      }
      if (failed) {
        // Never silently: the lead hears one line, and the text is kept where it can be read (the slot's .agent/).
        try {
          const f = join(process.cwd(), ".agent", `report-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
          mkdirSync(dirname(f), { recursive: true });
          writeFileSync(f, text);
          await this.matrix.sendToThread(`report dropped: ${failed.slice(0, 160)}; the full text is in ${f}`, [this.cfg.lead], this.lastThreadEvent);
          this.log(`report dropped, kept at ${f}`);
        } catch (e) { this.log(`post failed and the report could not be kept: ${(e as Error).message}`); }
      }
    };
    this.outbox = this.outbox.then(send);
    return this.outbox;
  }

  /** Runs until the CLI ends, a turn fails, or `signal` aborts. Resolves with the runner's exit code: 0 for a clean stop, 1 for a failure. */
  run(signal: AbortSignal): Promise<number> {
    return new Promise<number>((resolve) => {
      const cli: CliProcess = this.o.adapter.spawn();
      const stop = new AbortController();
      let turn: { timer: NodeJS.Timeout; watch?: NodeJS.Timeout } | null = null;
      let release: NodeJS.Timeout | null = null;
      let finished = false;
      // #161: a previous process that died during a turn leaves the state `running`/`hung`; its saved brief is replayed.
      let resume: string | undefined;
      let lostJob = false;
      try {
        const st = readFileSync(join(process.cwd(), ".agent", "state"), "utf8").trim();
        if (st === "running" || st === "hung") {
          try {
            const saved = JSON.parse(readFileSync(this.resumePath(), "utf8")) as { text?: string; at?: string };
            if (saved.text) {
              resume = saved.text;
              this.log(`resuming after a host restart: the previous process died during a turn (state ${st}); replaying the brief of ${saved.at ?? "unknown time"}`);
            } else lostJob = true;
          } catch { lostJob = true; }
        }
      } catch { /* a fresh slot: no state file, nothing to resume */ }
      // What the world can see of this turn: `running`, then `hung` when the watchdog fires, then `idle` (agentd reports it).
      const statePath = join(process.cwd(), ".agent", "state");
      const setState = (s: string) => { try { mkdirSync(dirname(statePath), { recursive: true }); writeFileSync(statePath, s); } catch { /* the slot may be gone */ } };
      /** When the CLI last said anything in the current turn: a turn with no event for too long is a blocked tool. */
      let lastEventAt = 0;
      let stallReported = false;
      /** How many times a turn that hit its tool-call limit was continued automatically (bounded). */
      let continuations = 0;

      const finish = async (code: number, message: string, note: (x: CliExit) => string = () => "") => {
        if (finished) return;
        finished = true;
        setState("done");
        if (turn) { clearTimeout(turn.timer); if (turn.watch) clearInterval(turn.watch); }
        if (release) clearTimeout(release);
        stop.abort();
        cli.kill();
        const x = await cli.exit;
        this.log(`stopping (exit ${code}): ${message}`);
        // A routine release is not news for the lead (it already read the answer, and the slot frees itself): posted
        // without a mention, so it does not wake anyone. A turn that ended in an error does wake the lead.
        const routine = /no message came within/.test(message);
        await this.post(`The worker stopped: ${message}${note(x)}`, !routine);
        resolve(code);
      };

      const pump = () => {
        if (release) { clearTimeout(release); release = null; }
        if (turn || finished || this.queue.length === 0) return;
        const batch = this.queue.splice(0);
        const text = batch.map((m) => `[message from ${m.sender}, event ${m.id}]\n${m.body}`).join("\n\n");
        if (this.o.stateDir) {
          try { mkdirSync(this.o.stateDir, { recursive: true }); writeFileSync(this.resumePath(), JSON.stringify({ text, at: new Date().toISOString() })); } catch { /* best effort */ }
        }
        const ms = this.o.turnTimeoutMs ?? 30 * 60_000;
        turn = { timer: setTimeout(() => void finish(1, `a turn took longer than ${ms / 1000} s and was cut off`, stderrNote), ms), watch: undefined };
        lastEventAt = Date.now();
        stallReported = false;
        setState("running");
        this.log(`turn start (${batch.length} message${batch.length === 1 ? "" : "s"})`);
        cli.sendTurn(text);

        // A turn that produces no event at all is not slow, it is blocked: the usual cause is a tool call that never
        // returns (a Matrix MCP read that waited on a homeserver without /relations did exactly this to eleven workers on
        // 2026-12-04). Say so once, then cut the turn instead of leaving the slot occupied until someone notices.
        const stall = this.o.stallAfterMs ?? 10 * 60_000;
        const hard = this.o.stallHardMs ?? stall * 2;
        const watch = setInterval(() => {
          if (finished || !turn) { clearInterval(watch); return; }
          const quiet = Date.now() - lastEventAt;
          if (!stallReported && quiet >= stall) {
            stallReported = true;
            setState("hung");
            this.log(`no output for ${Math.round(quiet / 60_000)} minutes; the turn looks blocked in a tool`);
            void this.post(`No output for ${Math.round(quiet / 60_000)} minutes on this turn: the CLI is probably blocked in a tool call (a Matrix MCP read that never returned did this before). If it is still silent at ${Math.round(hard / 60_000)} minutes the turn is cut and the slot freed.`, false);
          }
          if (quiet >= hard) { clearInterval(watch); void finish(1, `no output for ${Math.round(quiet / 60_000)} minutes: the turn was blocked in a tool and was cut`); }
        }, Math.max(250, Math.min(stall / 3, 60_000)));
        turn.watch = watch;
      };

      cli.onEvent((e: CliEvent) => {
        if (e.kind === "log") {
          this.log(`cli: ${e.line}`);
          // A progress line is output. agy prints `step tool done` / `system_message done` every couple of minutes inside a
          // long tool call, and counting only turn-ending events cut a healthy 20-minute turn three times in a row (#94).
          if (turn && !finished) { lastEventAt = Date.now(); stallReported = false; }
          return;
        }
        if (!turn || finished) return;
        clearTimeout(turn.timer);
        if (turn.watch) clearInterval(turn.watch);
        turn = null;
        lastEventAt = Date.now();
        setState("idle");
        if (!e.ok) {
          // A turn that hit its own tool-call limit is not a dead session: the work tree and the branch are still there,
          // and the next turn continues from them. Wasting a whole worker (and the lead's re-request) for a limit the
          // program can simply raise per turn is the waste; two continuations, then it is a real end.
          if (/error_max_turns|max turns/i.test(e.text || "") && continuations < 2) {
            continuations++;
            this.log(`turn ended at its tool-call limit; continuing automatically (${continuations}/2)`);
            turn = { timer: setTimeout(() => void finish(1, "a continued turn took longer than its timeout and was cut off", stderrNote), this.o.turnTimeoutMs ?? 30 * 60_000) };
            cli.sendTurn("Your previous turn ended because it reached the tool-call limit, not because the work was done. Continue from where you stopped: commit what is finished, push the branch, then carry on. Do not start over and do not re-read what you already read.");
            return;
          }
          void finish(1, `a turn ended in an error (${e.text || "no detail"})`, stderrNote);
          return;
        }
        let text = e.text || "(the turn ended with no text)";
        if (e.denials.length) text += `\n\nNot allowed to use: ${[...new Set(e.denials)].join(", ")} — the CLI's permission rules refused it for this job. A compound command (with &&, ; or a pipe), a command outside the allowed patterns, or a tool this kind does not have is refused as a whole: try one simple allowed command instead.`;
        this.log("turn end");
        void this.post(text, true).then(() => {
          pump();
          // The slot is worth more than an idle session: a worker that has answered waits a few minutes for a follow-up,
          // then releases the slot (the dispatcher sees the session end and reaps the record).
          if (!turn && !finished && this.queue.length === 0) {
            const ms = this.o.releaseAfterMs ?? 5 * 60_000;
            release = setTimeout(() => void finish(0, `the turn ended and no message came within ${Math.round(ms / 60_000)} minutes; the worker is released`), ms);
          }
        });
      });

      void cli.exit.then((x) => {
        if (finished) return;
        if (x.code === 0 && !x.signal) void finish(0, "the CLI exited normally.");
        else void finish(1, `the CLI ${describeExit(x)}.`, () => stderrNote(x));
      });

      const onAbort = () => void finish(0, "it was told to stop.");
      if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });

      // A worker that is started and never messaged must not hold its slot: a respawned or freshly prepared worker has no
      // turn, so the after-turn release timer is never armed. This one is: no message at all for `idleStartMs`.
      const idleStart = setTimeout(() => {
        if (!finished && !turn && this.queue.length === 0) void finish(0, `no message came within ${Math.round((this.o.idleStartMs ?? 15 * 60_000) / 60_000)} minutes of starting; the worker is released`);
      }, this.o.idleStartMs ?? 15 * 60_000);
      idleStart.unref?.();

      if (resume) {
        this.queue.push({
          sender: "program", id: "resume",
          body: `This worker's host restarted and the previous process was killed in the middle of its turn. Your brief is below; continue the same job in the same work tree (check git status and the branch) instead of starting over, and push the branch soon.\n\n${resume}`,
        });
        pump();
      } else if (lostJob) {
        // The brief was not kept (an older runner, or a lost state dir): say so instead of releasing the slot as if idle.
        this.log("the previous process died during a turn and no brief was saved: the slot cannot resume; the lead is told");
        void this.post(`This worker's host restarted while it was working and its brief was not saved here, so the job is not resumed. A new message or worker_request is needed; the work tree is kept at ${process.cwd()}.`, true);
      }

      void pollRoom(this.matrix, async (ev) => { if (this.accept(ev)) pump(); }, stop.signal, {
        pollTimeoutMs: this.o.pollTimeoutMs, retryMs: this.o.retryMs, maxRetryMs: this.o.maxRetryMs, log: (l) => this.log(`matrix: ${l}`),
      }).then((ok) => { if (!ok && !finished) void finish(1, "the Matrix server refused the slot's token, so the worker can no longer hear its lead."); });
    });
  }
}
