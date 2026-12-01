import { execFile } from "node:child_process";
import { MatrixMessage, MatrixPort, Mention, SendRequest } from "./types.js";

export type Exec = (cmd: string, args: string[], stdin: string, signal?: AbortSignal) => Promise<string>;

/** A failed tool call. The CLI exits non-zero and writes `koushi: <code>` to stderr, nothing else. */
export class KoushiError extends Error {
  constructor(readonly tool: string, readonly code: string, detail?: string) {
    super(`koushi ${tool}: ${code}${detail ? ` (${detail})` : ""}`);
  }
}

/** The error code out of the CLI's stderr (`koushi: <code>`); undefined when stderr is something else. */
export const koushiErrorCode = (stderr: string): string | undefined => /^koushi: (\S+)\s*$/m.exec(stderr)?.[1];

export const execWithStdin: Exec = (cmd, args, stdin, signal) =>
  new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, signal }, (err, stdout, stderr) =>
      err ? reject(new KoushiError(args[0] ?? "", koushiErrorCode(String(stderr)) ?? "exec_failed", String(stderr || err.message).trim().slice(0, 300))) : resolve(stdout),
    );
    // The CLI may exit (or fail) without reading its input: the write then fails with EPIPE. The exit is reported through the callback above.
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });

/**
 * Matrix through the Koushi command-line client (`koushi <tool> --args-stdin --json`), which speaks the
 * agent IPC. Today the feed is the `wait_for_mentions` long-poll (koushi-matrix#2118); when the push
 * subscription (#2132) exists, only `waitForMentions` changes.
 */
export class KoushiCli implements MatrixPort {
  constructor(private o: { command: string; accountId: string; exec?: Exec }) {}

  private async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    const exec = this.o.exec ?? execWithStdin;
    const out = await exec(this.o.command, [tool, "--args-stdin", "--json", "--timeout", "60"], JSON.stringify({ account_id: this.o.accountId, ...args }), signal);
    // `koushi --json` prints {"schema_version":1,"tool":<tool>,"result":<structuredContent>[,"account_id":..]}.
    // A failed call never gets here: the exit code is non-zero (see execWithStdin).
    let j: any;
    try { j = JSON.parse(out); } catch { throw new KoushiError(tool, "bad_output", "not JSON"); }
    if (j?.schema_version !== 1 || j.tool !== tool || typeof j.result !== "object" || j.result === null) {
      throw new KoushiError(tool, "bad_output", "not a schema_version 1 envelope for this tool");
    }
    return j.result;
  }

  async waitForMentions(cursor: string | undefined, timeoutMs: number, signal?: AbortSignal) {
    const r = await this.call("wait_for_mentions", { ...(cursor ? { cursor } : {}), timeout_ms: Math.min(timeoutMs, 50_000) }, signal);
    const mentions: Mention[] = (r.mentions ?? []).map((m: any) => ({
      cursor: m.cursor, roomId: m.room_id, eventId: m.event_id, senderId: m.sender_id,
      timestampMs: m.timestamp_ms, threadRoot: m.thread_root_event_id ?? null, kind: m.kind,
    }));
    return { mentions, cursor: r.cursor as string };
  }

  async getMessage(roomId: string, eventId: string): Promise<MatrixMessage> {
    const r = await this.call("get_message", { room_id: roomId, event_id: eventId });
    return { eventId, roomId, senderId: r.sender_id, timestampMs: r.timestamp_ms, body: r.body ?? null, threadRoot: r.thread_root_event_id ?? null };
  }

  async readThread(roomId: string, threadRoot: string, limit: number): Promise<MatrixMessage[]> {
    // read_room_messages has no thread filter yet: take recent history and keep the thread's messages.
    const r = await this.call("read_room_messages", { room_id: roomId, limit: Math.min(100, limit * 3) });
    return (r.messages as any[])
      .filter((m) => m.event_id === threadRoot || m.thread_root_event_id === threadRoot)
      .slice(0, limit)
      .reverse()
      .map((m) => ({ eventId: m.event_id, roomId, senderId: m.sender_id, timestampMs: m.timestamp_ms, body: m.body ?? null, threadRoot }));
  }

  async send(req: SendRequest): Promise<{ eventId: string }> {
    // Explicit mentions (koushi-matrix#2154) are not shipped: until then the ids are written into the text.
    const body = req.mentions.length ? `${req.mentions.join(" ")} ${req.body}` : req.body;
    const r = req.threadRoot
      ? await this.call("send_thread_reply", { room_id: req.roomId, thread_root_event_id: req.threadRoot, body, client_request_id: crypto.randomUUID() })
      : await this.call("send_message", { room_id: req.roomId, body, client_request_id: crypto.randomUUID() });
    return { eventId: r.event_id as string };
  }
}
