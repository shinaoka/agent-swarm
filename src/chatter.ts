import { Clock, systemClock } from "./util.js";
import { agentKind } from "./matrix/wake.js";

/**
 * Rules of the program against agents answering each other for nothing. Models do not hold back by being asked to; these
 * rules do not depend on them: a message that needs no action wakes nobody, and a repeated message is not sent twice.
 */

const LEADING_MENTIONS = /^(?:@[^\s:@]+:\S+[ \t]+)+/;

/** The Matrix ids a message opens with: the transport writes the ids it wakes in front of the text. */
export function leadingMentions(body: string): string[] {
  const m = LEADING_MENTIONS.exec(body);
  return m ? m[0].trim().split(/\s+/) : [];
}

export const withoutMentions = (body: string): string => body.replace(LEADING_MENTIONS, "").trim();

const ACK_START = /^(?:ok(?:ay)?|k|thanks?(?: you| a lot)?|thank you(?: very much)?|noted|got it|understood|ack(?:nowledged)?|roger|will do|sounds good|great|perfect|nice|cool|confirmed|received|copy|all good|no problem|you're welcome|welcome|cheers|👍|✅|🙏)\b/i;

/**
 * A message that is only an acknowledgement, a thanks or a "noted": short, no question, no result in it (no commit hash, link,
 * number or code). Nothing is asked and nothing can be done about it.
 */
export function isAcknowledgement(body: string): boolean {
  const t = withoutMentions(body).replace(/\s+/g, " ").trim();
  if (!t || t.length > 100 || t.split(" ").length > 9) return false;
  if (/\?/.test(t)) return false;
  if (/[0-9a-f]{7,}|https?:\/\/|`|\d/i.test(t)) return false;
  // "ok, now do X" is an instruction: only a message of at most two short sentences that begins with the acknowledgement
  const sentences = t.split(/(?<=[.!])\s+/).filter(Boolean);
  if (sentences.length > 2) return false;
  if (!ACK_START.test(t) && !/^(?:the )?(?:status|state) (?:is )?(?:unchanged|the same)\b/i.test(t)) return false;
  // text after the acknowledgement that asks for something is not an acknowledgement
  return !/\b(please|could you|can you|would you|need|must|should|now (?:do|run|start|go)|next|also|but|however|instead)\b/i.test(t);
}

/** Lower case, mentions off, whitespace folded: two messages that say the same thing compare equal. */
export const normalize = (body: string): string => withoutMentions(body).toLowerCase().replace(/\s+/g, " ").replace(/[^\p{L}\p{N} ]/gu, "").trim();

/**
 * A message whose whole content is "there is nothing for you to do": a state narration that costs the reader attention
 * and the sender a run. The agents wrote dozens of these ("info only, no action", "already done in the lane", "nothing
 * to do") in one afternoon. A result, a question or a correction is not caught here.
 */
const NOTHING_TO_DO = /(?:^|\n)\s*(?:[-*]\s*)?(?:info(?:rmation)? only[,: ]|no action (?:needed|required)|nothing (?:to do|left|for you|else to add)|already (?:done|merged|running|served)|lane (?:is )?not empty|this is a no-op|nothing else (?:to|for)|checked\b[^\n]{0,120}\b(?:it holds|nothing(?: else)? (?:to|needs?)))/i;

export function isNothingToDo(body: string): boolean {
  const t = withoutMentions(body).replace(/\s+/g, " ").trim();
  if (!t) return true;
  if (!NOTHING_TO_DO.test(t)) return false;
  // A message that carries a question, a number or a link is not a bare status: it may be the only trace of a decision.
  return !/[?]|https?:\/\/|[0-9a-f]{7,}/.test(t);
}


/**
 * A promise in place of an answer: "確認して答えます", "I'll check and report back". The owner reads it as a reply and gets
 * nothing. The languages are the ones this swarm speaks; the structural half of the check is in `check` below (a promise
 * after a run that called no tool is not sent).
 */
const PROMISE = /(?:確認(?:して|の上|後|いたします|します)[^\n]{0,20}(?:答え|返信|報告|お伝え)|調べ(?:て|ます)[^\n]{0,20}(?:答え|報告|お伝え)|(?:あとで|後で|改めて)[^\n]{0,12}(?:答え|報告|お伝え)|\b(?:i(?:'| wi)ll|let me|we(?:'| wi)ll)\s+(?:check|look into|investigate|verify|confirm|dig into)\b|\b(?:checking|looking into|investigating|verifying)\b[^\n]{0,24}\b(?:will|and)\b[^\n]{0,16}\b(?:report|answer|reply|confirm)|我(?:去|会)?(?:确认|查)(?:一下)?[^\n]{0,16}(?:回复|答复|报告)|확인(?:하고|한 뒤)[^\n]{0,16}(?:답변|보고|알려))/i;

/** Whether the message is nothing but an announcement that a check is coming (no result, no number, no link). */
export function isPromise(body: string): boolean {
  const t = withoutMentions(body).replace(/\s+/g, " ").trim();
  if (!t || t.length > 400) return false;
  if (!PROMISE.test(t)) return false;
  // A promise that also carries a finding is a report, not a promise.
  return !/[?]|https?:\/\/|[0-9a-f]{7,}|\d{2,}/.test(t);
}

/**
 * A pre-acknowledgement: "渡します", "I'll pass it on", "receive → hand over". Measured 2026-12-10: almost every owner
 * instruction got one of these followed by the result, doubling the owner's room without adding a fact (issue #89).
 */
const PRE_ACK = /^[\s\S]{0,200}?(?:(?:お)?(?:渡し|お伝え|対応|確認|進め|共有)(?:ます|します|いたします)|(?:i(?:'| )?ll|we(?:'| )?ll|let me)\s+(?:pass|hand|forward|relay|take|handle|check|share)\b[\s\S]{0,60}?\b(?:to|with|it|on)\b)/i;

/** Whether the message is only an announcement that something is about to be handed on (no result, no question). */
export function isPreAcknowledgement(body: string): boolean {
  const t = withoutMentions(body).replace(/\s+/g, " ").trim();
  if (!t || t.length > 300) return false;
  if (!PRE_ACK.test(t)) return false;
  return !/[?]|https?:\/\/|[0-9a-f]{7,}|\d{2,}|\n/.test(t);
}

export type SendVerdict = { ok: true } | { ok: false; kind: "duplicate" | "acknowledgement" | "nothing_to_do" | "promise"; reason: string };

/**
 * What an agent may send. Two refusals, both returned to the model as the tool's answer (nothing is posted):
 * - the same message as one it sent into the same room and thread recently (a repeated status post);
 * - an acknowledgement addressed to another agent (a mention of a colleague must carry an action or a question).
 */
export class SendGuard {
  private recent = new Map<string, Array<{ at: number; text: string }>>();
  constructor(private o: { clock?: Clock; windowMs?: number } = {}) {}

  check(m: { roomId: string; threadRoot?: string; body: string; mentions: string[]; toolsSince?: number }): SendVerdict {
    const now = (this.o.clock ?? systemClock)().getTime();
    const windowMs = this.o.windowMs ?? 30 * 60_000;
    const key = `${m.roomId}|${m.threadRoot ?? ""}`;
    const text = normalize(m.body);
    const list = (this.recent.get(key) ?? []).filter((x) => now - x.at < windowMs);
    this.recent.set(key, list);
    if (text && list.some((x) => x.text === text)) return { ok: false, kind: "duplicate", reason: "not sent: you already sent this very message here. Do not repeat a status; say something new or nothing." };
    if (isPreAcknowledgement(m.body)) {
      return { ok: false, kind: "nothing_to_do", reason: "not sent: this only announces the hand-off. Post one message after it is done, with the step ids — the owner reads a result, not a receipt." };
    }
    if (isNothingToDo(m.body)) {
      return { ok: false, kind: "nothing_to_do", reason: "not sent: the message says there is nothing to do. Say nothing instead — the owner and the colleagues do not need a report that reports nothing." };
    }
    if (isPromise(m.body) && (m.toolsSince ?? 1) === 0) {
      return { ok: false, kind: "promise", reason: "not sent: it announces a check instead of carrying its result, and this run has not called a tool since the message it answers. Call the tool, then answer in one message — or say nothing." };
    }
    if (m.mentions.some((id) => ["superagent", "lead", "worker"].includes(agentKind(id))) && isAcknowledgement(m.body)) {
      return { ok: false, kind: "acknowledgement", reason: "not sent: an acknowledgement, thanks or \"noted\" to a colleague wakes it for nothing. Mention a colleague only with an action or a question; otherwise send nothing." };
    }
    list.push({ at: now, text });
    return { ok: true };
  }
}

export type Needs = "action" | "answer" | "none";
const AGENT_KINDS = ["superagent", "lead", "worker"];
export const isAgent = (id: string): boolean => AGENT_KINDS.includes(agentKind(id));

/**
 * A message that mentions a colleague says what the colleague must do about it. `none` (an FYI, a status, a thanks) posts the
 * message but takes the colleague's mention off, so it wakes nobody; `action` and `answer` keep it. The owner's mention is
 * kept whatever is said (their client notifies on mentions only). Not saying is an error: a mention of a colleague is never
 * made by default.
 */
export function resolveNeeds(mentions: string[], needs: string | undefined): { mentions: string[]; note?: string } | { error: string } {
  const peers = mentions.filter(isAgent);
  if (!peers.length) return { mentions };
  if (needs !== "action" && needs !== "answer" && needs !== "none") return { error: `not sent: you mention ${peers.join(", ")}. Say what they must do about it with needs: "action" (they must do something), "answer" (they must reply) or "none" (information only: they are not woken). A thanks or a "noted" is not sent at all.` };
  if (needs === "none") return { mentions: mentions.filter((id) => !isAgent(id)), note: ` (needs none: ${peers.join(", ")} not woken)` };
  return { mentions };
}
