import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { WakeBudget } from "./budget.js";
import type { ChannelConfig } from "./config.js";
import { MatrixClient, MatrixError, type MatrixEvent } from "./matrix.js";

export interface ChannelOptions {
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
  /** Server-side hold time of one sync request. */
  pollTimeoutMs?: number;
  /** First retry delay after a failed sync; doubles up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
}

const INSTRUCTIONS =
  "Messages from your lead (or the superagent) in your job's Matrix thread arrive as " +
  '<channel source="matrix" sender="..." event_id="..." thread_root="...">. ' +
  "Answer with the matrix_send tool; it always posts into the same thread, and you must name in `mentions` every user who should be woken by it " +
  "(normally the sender of the message you answer; use an empty list to wake nobody). " +
  "Do not mention someone just to say thanks or to acknowledge: every mention wakes an agent and wake budgets are limited. " +
  "matrix_read shows the recent messages of the thread, including ones that did not wake you.";

export function isMessageInThread(ev: MatrixEvent, root: string): boolean {
  if (ev.type !== "m.room.message") return false;
  const rel = ev.content?.["m.relates_to"];
  if (rel?.rel_type === "m.replace") return false; // an edit is not a new message
  return ev.event_id === root || (rel?.rel_type === "m.thread" && rel.event_id === root);
}

function mentions(ev: MatrixEvent, user: string): boolean {
  const ids = ev.content?.["m.mentions"]?.user_ids;
  return Array.isArray(ids) && ids.includes(user);
}

export class WorkerChannel {
  readonly server: Server;
  private readonly matrix: MatrixClient;
  private readonly budget: WakeBudget;
  private readonly allowed: Set<string>;
  private readonly delivered = new Set<string>();
  private lastThreadEvent: string;
  private readonly log: (line: string) => void;

  constructor(private readonly cfg: ChannelConfig, private readonly opts: ChannelOptions = {}) {
    this.log = opts.log ?? ((l) => process.stderr.write(`worker-channel: ${l}\n`));
    this.matrix = new MatrixClient(cfg, opts.fetch);
    this.budget = new WakeBudget(cfg.wakeBudget.max, cfg.wakeBudget.windowSeconds * 1000, opts.now);
    this.allowed = new Set(cfg.allowedSenders);
    this.lastThreadEvent = cfg.threadRoot;
    this.server = new Server(
      { name: "matrix", version: "0.1.0" },
      { capabilities: { experimental: { "claude/channel": {} }, tools: {} }, instructions: INSTRUCTIONS },
    );
    this.registerTools();
  }

  private registerTools(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "matrix_send",
          description: "Post a message in your job's Matrix thread. `mentions` is required and explicit: the user ids that should be woken (may be empty).",
          inputSchema: {
            type: "object",
            properties: {
              text: { type: "string", description: "The message." },
              mentions: { type: "array", items: { type: "string" }, description: "Matrix user ids to mention, e.g. [\"@lead-x:server\"]. Empty list wakes nobody." },
            },
            required: ["text", "mentions"],
          },
        },
        {
          name: "matrix_read",
          description: "Read the most recent messages of your job's Matrix thread (oldest first), from the lead, the superagent and yourself.",
          inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100, description: "How many (default 20)." } } },
        },
      ],
    }));
    this.server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      try {
        if (req.params.name === "matrix_send") return await this.send(args);
        if (req.params.name === "matrix_read") return await this.read(args);
        throw new Error(`unknown tool: ${req.params.name}`);
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: (e as Error).message }] };
      }
    });
  }

  private async send(args: Record<string, unknown>) {
    const { text, mentions: m } = args;
    if (typeof text !== "string" || text === "") throw new Error("text must be a non-empty string");
    if (!Array.isArray(m) || !m.every((x) => typeof x === "string" && /^@[^:\s]+:\S+$/.test(x))) {
      throw new Error("mentions is required: an array of Matrix user ids (empty to wake nobody)");
    }
    const id = await this.matrix.sendToThread(text, [...new Set(m as string[])], this.lastThreadEvent);
    this.lastThreadEvent = id;
    return { content: [{ type: "text" as const, text: `sent ${id}` }] };
  }

  private async read(args: Record<string, unknown>) {
    const limit = args.limit === undefined ? 20 : Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be an integer from 1 to 100");
    const events = (await this.matrix.readThread(limit)).filter((e) => e.type === "m.room.message" && (this.allowed.has(e.sender) || e.sender === this.cfg.userId));
    const lines = events.map((e) => {
      const to = e.content?.["m.mentions"]?.user_ids ?? [];
      return `${new Date(e.origin_server_ts).toISOString()} ${e.sender} ${e.event_id} mentions=[${to.join(",")}]\n${e.content?.body ?? ""}`;
    });
    return { content: [{ type: "text" as const, text: lines.join("\n\n") || "(no messages)" }] };
  }

  /** Decide and deliver. Exposed for tests; `run` calls it for every synced event. */
  async handle(ev: MatrixEvent): Promise<boolean> {
    if (!isMessageInThread(ev, this.cfg.threadRoot) || this.delivered.has(ev.event_id)) return false;
    this.delivered.add(ev.event_id);
    if (ev.sender === this.cfg.userId) return false;
    if (!this.allowed.has(ev.sender)) { this.log(`dropped ${ev.event_id}: sender not allowed`); return false; }
    this.lastThreadEvent = ev.event_id;
    if (!mentions(ev, this.cfg.userId)) return false;
    if (!this.budget.take(ev.sender)) { this.log(`dropped ${ev.event_id}: wake budget of ${ev.sender} spent`); return false; }
    await this.server.notification({
      method: "notifications/claude/channel",
      params: { content: String(ev.content?.body ?? ""), meta: { sender: ev.sender, event_id: ev.event_id, thread_root: this.cfg.threadRoot } },
    });
    return true;
  }

  /** The long-poll loop. Returns when `signal` aborts or the token is refused. */
  async run(signal: AbortSignal): Promise<void> {
    const pollMs = this.opts.pollTimeoutMs ?? 30_000;
    let since: string | undefined;
    let delay = this.opts.retryMs ?? 1000;
    const maxDelay = this.opts.maxRetryMs ?? 30_000;
    while (!signal.aborted) {
      try {
        // The first request does not wait: the thread's opening message may already be there.
        const r = await this.matrix.sync(since, since === undefined ? 0 : pollMs, signal);
        since = r.nextBatch;
        delay = this.opts.retryMs ?? 1000;
        for (const ev of r.events) {
          try { await this.handle(ev); } catch (e) { this.log(`delivery failed: ${(e as Error).message}`); }
        }
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof MatrixError && (e.status === 401 || e.status === 403)) { this.log(`token refused (${e.errcode}); stopping`); return; }
        this.log(`sync failed: ${(e as Error).message}; retrying in ${delay} ms`);
        await new Promise<void>((res) => { const t = setTimeout(res, delay); signal.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true }); });
        delay = Math.min(delay * 2, maxDelay);
      }
    }
  }
}
