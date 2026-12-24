import { join } from "node:path";
import { kindFamily } from "./worker-kinds.js";
import { formatIn } from "./time.js";
import { JsonState } from "./state.js";

/** What a lead asks for, in its work room. The message is the durable form: the superagent rebuilds its queue from it. */
export interface RequestFields {
  lead: string;
  kind: string;
  repo: string;
  step?: string;
  /** 1 is the most urgent. */
  priority: number;
  /** The model the requester needs (`gpt`, `deepseek`, `sonnet`, `opus`, `gemini`), when the kind alone is not enough (#242). */
  model?: string;
  /** One line and the few points the superagent must judge: the details live in a file (see `details`). */
  brief: string;
  /** Where the full instructions are, as a path on this machine (the lead writes them, the program moves them). */
  details?: string;
}

export const DEFAULT_PRIORITY = 5;
export const REQUEST_HEADER = "dispatch-input: worker-request";
const CANCEL_HEADER = "dispatch-input: worker-cancel";
const ANSWER_HEADER = /^\s*lead-input:\s*worker-answer\s+(\S+)\s+(started|waiting|refused)\b[ \t]*\n?/i;

/**
 * The appservice writes the mentioned ids at the start of a message body (so a client that ignores `m.mentions` still
 * shows whom it is for). A message that opens with a header line has them in front of it; this takes them off, for the
 * header only: `@a:x @b:x lead-input: ...` is `lead-input: ...`.
 */
export const withoutMentionPrefix = (body: string): string => body.replace(/^(?:@[^\s:@]+:\S+[ \t]+)+/, "");

/** The body of the request a lead posts in `#sir`: a header line, `key: value` lines, a blank line, the brief. */
export function formatRequest(r: RequestFields): string {
  return [
    REQUEST_HEADER,
    `lead: ${r.lead}`, `kind: ${r.kind}`, ...(r.model ? [`model: ${r.model}`] : []), `repo: ${r.repo}`, ...(r.step ? [`step: ${r.step}`] : []), `priority: ${r.priority}`, ...(r.details ? [`details: ${r.details}`] : []),
    "", r.brief,
  ].join("\n");
}

/** The fields of a request message, or undefined when the message is not one (or is malformed: it is then just a message). */
export function parseRequest(body: string): RequestFields | undefined {
  const lines = withoutMentionPrefix(body).split("\n");
  if (lines[0]?.trim() !== REQUEST_HEADER) return undefined;
  const blank = lines.indexOf("");
  const head = new Map<string, string>();
  for (const l of lines.slice(1, blank < 0 ? lines.length : blank)) {
    const i = l.indexOf(":");
    if (i > 0) head.set(l.slice(0, i).trim(), l.slice(i + 1).trim());
  }
  const priority = Number(head.get("priority") ?? DEFAULT_PRIORITY);
  const { lead, kind, repo } = { lead: head.get("lead"), kind: head.get("kind"), repo: head.get("repo") };
  if (!lead || !kind || !repo || !Number.isInteger(priority) || priority < 1) return undefined;
  return { lead, kind, ...(head.get("model") ? { model: head.get("model") } : {}), repo, ...(head.get("step") ? { step: head.get("step") } : {}), priority, ...(head.get("details") ? { details: head.get("details") } : {}), brief: blank < 0 ? "" : lines.slice(blank + 1).join("\n").trim() };
}

/** A lead withdraws a request it posted: the step was dropped, or another carrier took the work. */
export function formatCancel(c: { lead: string; request: string; reason?: string }): string {
  return [CANCEL_HEADER, `lead: ${c.lead}`, `request: ${c.request}`, ...(c.reason ? [`reason: ${c.reason}`] : [])].join("\n");
}

export function parseCancel(body: string): { lead: string; request: string; reason?: string } | undefined {
  const lines = withoutMentionPrefix(body).split("\n");
  if (lines[0]?.trim() !== CANCEL_HEADER) return undefined;
  const head = new Map<string, string>();
  for (const l of lines.slice(1)) { const i = l.indexOf(":"); if (i > 0) head.set(l.slice(0, i).trim(), l.slice(i + 1).trim()); }
  const lead = head.get("lead"), request = head.get("request");
  if (!lead || !request || !request.startsWith("$")) return undefined;
  return { lead, request, ...(head.get("reason") ? { reason: head.get("reason")! } : {}) };
}

/** The superagent's answer, headed so the lead's program can record it before the lead's model reads it. */
export function formatAnswer(id: string, outcome: "started" | "waiting" | "refused", text: string): string {
  return `lead-input: worker-answer ${id} ${outcome}\n${text}`;
}

export function parseAnswer(body: string): { id: string; outcome: "started" | "waiting" | "refused"; text: string } | undefined {
  body = withoutMentionPrefix(body);
  const m = ANSWER_HEADER.exec(body);
  return m ? { id: m[1], outcome: m[2].toLowerCase() as "started" | "waiting" | "refused", text: body.slice(m[0].length) } : undefined;
}

/** A request as the superagent keeps it. */
export interface QueuedRequest extends RequestFields {
  /** The Matrix event id of the request message; the answer is a reply in its thread. */
  id: string;
  /** The Matrix account that sent it: whom the answer mentions. */
  sender: string;
  /** The room the request was posted in (the lead's work room): the answer is posted there, in the request's thread. */
  room?: string;
  at: string;
  /** Set when a lead was told to wait: the time the superagent said it would look again. */
  until?: string;
  /** The reason last given for the wait: the same words again are not news (#57). */
  waitReason?: string;
  closed?: { at: string; outcome: "started" | "refused" | "cancelled"; text: string; /** the worker that started, for a `started` answer */ worker?: string };
  /** The superagent has answered at least once (started, refused, or told to wait). */
  answeredAt?: string;
}

export interface RequestData { requests: QueuedRequest[] }

const MIN = 60_000;
/** A request nobody answered for this long is reported by the stall check. */
export const UNANSWERED_MINUTES = 10;

/**
 * The superagent's queue of worker requests: one JSON file in its state directory. The truth is the messages in
 * `#sir` (the feed replays them after a crash, and `add` ignores an id it already holds); this is what the
 * dispatch lane reads.
 */
export class RequestBook {
  private s: JsonState<RequestData>;
  constructor(stateDir: string) {
    this.s = new JsonState<RequestData>(join(stateDir, "worker-requests.json"), { requests: [] });
  }

  /** Workers the dispatcher granted in this process: `dispatch_answer started` may name only these (with the kind). */
  private granted = new Map<string, string>();
  grant(worker: string, kind?: string): void { this.granted.set(worker, kind ?? ""); }
  wasGranted(worker: string): boolean { return this.granted.has(worker); }
  /** #269: drop a "look again at …" that the table has overtaken (a slot of the family is free). */
  clearWait(id: string): void {
    const r = this.get(id);
    if (!r) return;
    delete r.until;
    delete r.waitReason;
    this.s.save();
  }

  /** #242: the kind a granted worker was started with, so the answer can name the model that actually ran. */
  grantedKind(worker: string): string | undefined { return this.granted.get(worker) || undefined; }

  add(r: QueuedRequest): boolean {
    if (this.s.value.requests.some((x) => x.id === r.id)) return false;
    this.s.value.requests.push(r);
    this.prune();
    this.s.save();
    return true;
  }

  get(id: string): QueuedRequest | undefined {
    return this.s.value.requests.find((x) => x.id === id);
  }

  /**
   * An earlier request for the same (lead, step) that still stands: unanswered, told to wait, or answered `started`. A
   * refused one does not: the lead may ask again with a corrected brief.
   */
  duplicateOf(lead: string, step: string | undefined, id: string, kind?: string, now?: number): QueuedRequest | undefined {
    if (!step) return undefined;
    const t = now ?? Date.now();
    return this.s.value.requests.find((x) => {
      if (x.id === id || x.lead !== lead || x.step !== step) return false;
      // The identity is (lead, step, CLI family): pi-minisforum and pi-deepseek-mac are one CLI, so a second request of
      // the same family is a duplicate; another CLI (claude, agy) is a replacement, not a duplicate (#182).
      if (kind !== undefined && kindFamily(x.kind) !== kindFamily(kind)) return false;
      // An answered request never blocks, whatever `until` it carried before the answer: a refused one that was told to
      // wait earlier made every corrected re-post a duplicate, and `worker_request_cancel` said there was nothing to
      // withdraw (#108).
      if (x.closed) return false;                                 // started/refused: the answer is final
      // #179: an open request (unanswered, or told to wait) blocks whatever its age. The old ten-minute expiry let a
      // lead's retry, released at the same ten minutes, queue a second request beside the first — two open requests for
      // one (lead, step, kind), which the lane could start twice. The lead withdraws an obsolete request with
      // `worker_request_cancel`; the stall check reports one nobody answers.
      return true;
    });
  }

  /** Not closed: unanswered, or told to wait. Highest priority (lowest number) first, then oldest. */
  pending(): QueuedRequest[] {
    return this.s.value.requests.filter((r) => !r.closed)
      .sort((a, b) => a.priority - b.priority || Date.parse(a.at) - Date.parse(b.at) || (a.id < b.id ? -1 : 1));
  }

  /** The superagent told the lead to wait, and when it will look again. */
  wait(id: string, until: Date, now: Date, reason?: string): boolean {
    const r = this.get(id);
    if (!r || r.closed) return false;
    r.until = until.toISOString();
    r.answeredAt = now.toISOString();
    if (reason) r.waitReason = reason;
    this.s.save();
    return true;
  }

  close(id: string, outcome: "started" | "refused" | "cancelled", text: string, now: Date, worker?: string): boolean {
    const r = this.get(id);
    if (!r || r.closed) return false;
    r.closed = { at: now.toISOString(), outcome, text, ...(worker ? { worker } : {}) };
    r.answeredAt = now.toISOString();
    delete r.until;
    this.s.save();
    return true;
  }

  /** Requests the stall check reports: never answered for ten minutes, or past the time the superagent gave. */
  stalled(now: Date): Array<{ request: QueuedRequest; why: string }> {
    const t = now.getTime();
    const out: Array<{ request: QueuedRequest; why: string }> = [];
    for (const r of this.pending()) {
      if (r.until) {
        if (Date.parse(r.until) <= t) out.push({ request: r, why: `told to wait until ${r.until}, which has passed` });
      } else if (!r.answeredAt && t - Date.parse(r.at) >= UNANSWERED_MINUTES * MIN) {
        out.push({ request: r, why: `unanswered for ${Math.floor((t - Date.parse(r.at)) / MIN)} minutes` });
      }
    }
    return out;
  }

  /** Closed requests older than a week go; the messages in `#sir` remain. */
  private prune(): void {
    const cutoff = Date.now() - 7 * 86_400_000;
    this.s.value.requests = this.s.value.requests.filter((r) => !r.closed || Date.parse(r.closed.at) > cutoff);
  }
}

/** One line per request, in the order given: what the dispatch lane reads. */
export function describeRequest(r: QueuedRequest, tz = "UTC"): string {
  const at = formatIn(Date.parse(r.at), tz);
  // #269: a look-again time is not a gate. Saying it as a fact beside the request made the lane read it as "not due yet"
  // while slots were free; it is cleared the moment a slot of this request's family frees.
  const until = r.until ? `; a previous run said to look again at ${formatIn(Date.parse(r.until), tz)} — that is only a hint, and the program clears it as soon as a slot of this family is free` : "";
  return `- ${r.id} [priority ${r.priority}] ${r.lead} wants a ${r.kind} for ${r.repo}${r.step ? `, step ${r.step}` : ""} (asked ${at}${until})${r.details ? `\n  details: ${r.details}` : ""}\n  brief: ${r.brief.replace(/\n/g, "\n  ")}`;
}

/**
 * The first idle slot of `kind`, from the worker table `name\tkind\tstate\tmachine\t…` (#121). A request whose kind has a free
 * slot is a case the program can settle itself: nothing in it needs a model's judgement, and the model's run is what cost the
 * tokens. `undefined` means "let the lane decide", which is where a real choice lives.
 */
export function firstFreeSlot(table: string, kind: string): string | undefined {
  for (const line of (table ?? "").split("\n")) {
    const c = line.split("\t");
    if (c.length > 2 && c[1] === kind && c[2] !== "running") return c[0];
  }
  return undefined;
}
