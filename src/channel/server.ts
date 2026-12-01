import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ChannelConfig } from "./config.js";
import { MatrixClient } from "./matrix.js";

const INSTRUCTIONS =
  "Your final answer of every turn is posted to your lead in your job's Matrix thread for you; you do not have to send it. " +
  "Use matrix_send only to say something in between (progress, a question) and name in `mentions` every user who should be woken by it " +
  "(normally your lead; use an empty list to wake nobody). " +
  "Do not mention someone just to say thanks or to acknowledge: every mention wakes an agent and wake budgets are limited. " +
  "matrix_read shows the recent messages of the thread, including ones that did not wake you.";

export interface MatrixToolsOptions { fetch?: typeof fetch }

/** The optional MCP server a headless worker may use to post into its thread on its own, and to read it. Nothing depends on it. */
export class MatrixTools {
  readonly server: Server;
  private readonly matrix: MatrixClient;
  private readonly allowed: Set<string>;

  constructor(private readonly cfg: ChannelConfig, opts: MatrixToolsOptions = {}) {
    this.matrix = new MatrixClient(cfg, opts.fetch);
    this.allowed = new Set(cfg.allowedSenders);
    this.server = new Server({ name: "matrix", version: "0.2.0" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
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
    const id = await this.matrix.sendToThread(text, [...new Set(m as string[])], this.cfg.threadRoot);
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
}
