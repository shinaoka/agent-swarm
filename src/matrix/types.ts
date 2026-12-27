/** Matrix, as the superagent needs it. Koushi is one implementation; switching to its push feed is local to it. */
export interface Mention {
  cursor: string;
  roomId: string;
  eventId: string | null;
  senderId: string;
  timestampMs: number;
  /** Null for a top-level message: it starts its own thread. */
  threadRoot: string | null;
  kind: "mention" | "dm" | "invite" | "report";
  /** When the program received the push (ms since the epoch), if the transport pushes: the start of the mention-to-run time. */
  receivedMs?: number;
}

export interface MatrixMessage {
  eventId: string;
  roomId: string;
  senderId: string;
  timestampMs: number;
  body: string | null;
  threadRoot?: string | null;
}

export interface SendRequest {
  roomId: string;
  /** Thread root event id; omit for a new top-level message. */
  threadRoot?: string;
  body: string;
  /** Matrix user ids this message is meant to wake. Always stated, possibly empty. */
  mentions: string[];
  /** Appservice only: send as this user of the appservice's namespace instead of the program's own account. */
  sender?: string;
}

export interface MatrixPort {
  /** Long-poll for mentions after `cursor`; resolves with an empty list on timeout. */
  waitForMentions(cursor: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<{ mentions: Mention[]; cursor: string }>;
  getMessage(roomId: string, eventId: string): Promise<MatrixMessage>;
  /** Recent messages of a thread, oldest first, if the transport can tell. */
  readThread(roomId: string, threadRoot: string, limit: number): Promise<MatrixMessage[]>;
  send(req: SendRequest): Promise<{ eventId: string }>;
  /** Show "… is typing" in a room while a run works: an ephemeral EDU, not a message (2026-12-09). */
  typing?(roomId: string, typing: boolean, timeoutMs?: number): Promise<void>;
  /** Re-join a room as this agent's account (#244: a sender whose membership is `leave` gets 403 on send). */
  rejoin?(roomId: string): Promise<void>;
  /** #298: the two-member room this account shares with the owner (a lead's DM), so a question reaches the owner even when
   * the run was not woken in that DM. Absent or undefined: no such room. */
  ownerDm?(ownerId: string): Promise<string | undefined>;
  /** #301: the rooms this account has joined, for the startup check that names a missing membership. */
  rooms?(): Promise<string[]>;
  /** Bring the transport up before the first `waitForMentions` (the appservice starts listening); absent for the others. */
  start?(): Promise<void>;
  stop?(): Promise<void>;
}
