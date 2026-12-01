import { Clock, systemClock } from "../util.js";

/** The localparts of the agents' namespace (design: `@superagent`, `@lead-*`, `@*-w*`). */
export const SUPERAGENT_LOCALPART = "superagent";
const LEAD = /^lead-[^:]+$/;
const WORKER = /^[^:]+-w\d+$/;

export type AgentKind = "superagent" | "lead" | "worker" | "other";

export const serverNameOf = (userId: string): string => userId.slice(userId.indexOf(":") + 1);
const localpartOf = (userId: string): string => userId.slice(1, userId.indexOf(":"));

/** What kind of agent a Matrix user id is, by the namespace. Workers are checked first: `lead-x-w1` is a worker. */
export function agentKind(userId: string): AgentKind {
  if (!/^@[^:]+:.+$/.test(userId)) return "other";
  const lp = localpartOf(userId);
  if (WORKER.test(lp)) return "worker";
  if (lp === SUPERAGENT_LOCALPART) return "superagent";
  if (LEAD.test(lp)) return "lead";
  return "other";
}

/** Escape a user id (or a part of it) for a regular expression in the registration file. */
export const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The regular expressions the registration's `users` namespaces carry, for one server name. */
export const namespaceRegexes = (serverName: string) => ({
  superagent: `@${SUPERAGENT_LOCALPART}:${reEscape(serverName)}`,
  leads: `@lead-[^:]+:${reEscape(serverName)}`,
  workers: `@[^:]+-w[0-9]+:${reEscape(serverName)}`,
});

export interface WakeFilterOptions {
  role: "superagent" | "lead";
  /** The agent this program runs as. */
  selfId: string;
  ownerId: string;
  /** Rooms where this lead's own workers talk to it (`#sir-<lead>`); workers are heard nowhere else. */
  workRooms?: string[];
  /** Explicit ids besides the owner that may wake it (a lead's `askers`). */
  askers?: string[];
  /** At most `max` wakes from one sender (the owner excepted) in any `windowMs`. */
  budget?: { max: number; windowMs: number };
  clock?: Clock;
}

export type Verdict = { ok: true } | { ok: false; reason: string };

/**
 * Who may wake this agent, and how often. Checked on every pushed event before it is stored, let alone shown to a
 * model. The owner always passes and is never counted. Everyone else must be on this server (a user id from another
 * server is never an agent of ours), be on the list for the role, and stay within the wake budget.
 * - superagent: the owner and the leads (a lead's worker request arrives as a mention in `#sir`).
 * - lead: the owner, the superagent, other leads, its `askers`, and workers, in its work rooms only.
 */
export class WakeFilter {
  private recent = new Map<string, number[]>();
  private clock: Clock;
  private server: string;
  constructor(private o: WakeFilterOptions) {
    this.clock = o.clock ?? systemClock;
    this.server = serverNameOf(o.selfId);
  }

  /** Is the sender on the list (no budget)? Used for invites too. */
  allowed(senderId: string, roomId: string): Verdict {
    if (senderId === this.o.ownerId) return { ok: true };
    if (senderId === this.o.selfId) return { ok: false, reason: "own event" };
    if (serverNameOf(senderId) !== this.server) return { ok: false, reason: "not a user of this server" };
    if (this.o.askers?.includes(senderId)) return { ok: true };
    const kind = agentKind(senderId);
    if (kind === "lead") return { ok: true };
    if (kind === "superagent" && this.o.role === "lead") return { ok: true };
    if (kind === "worker" && this.o.role === "lead") return this.o.workRooms?.includes(roomId) ? { ok: true } : { ok: false, reason: "a worker outside the work room" };
    return { ok: false, reason: "not on the list" };
  }

  /** The list, then the budget. A refused wake does not use up budget; an allowed one does, even if the event is later dropped. */
  check(senderId: string, roomId: string): Verdict {
    const v = this.allowed(senderId, roomId);
    if (!v.ok || senderId === this.o.ownerId || !this.o.budget) return v;
    const now = this.clock().getTime();
    const from = now - this.o.budget.windowMs;
    const list = (this.recent.get(senderId) ?? []).filter((t) => t > from);
    if (list.length >= this.o.budget.max) { this.recent.set(senderId, list); return { ok: false, reason: `wake budget exhausted (${this.o.budget.max} per ${Math.round(this.o.budget.windowMs / 60000)} min)` }; }
    list.push(now);
    this.recent.set(senderId, list);
    return { ok: true };
  }
}
