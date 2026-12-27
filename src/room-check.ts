/**
 * #301: the rooms an agent must be able to post to, checked at startup so a missing membership is named then and there
 * instead of failing at send time (a lead's needs_owner question answered 403 "cannot join a room that is not public").
 * Pure: the caller passes the account's joined rooms and the rooms it must reach.
 */
export interface RoomCheck {
  /** How the account is named in a message ("lead-hpc", "superagent"). */
  who: string;
  /** The rooms the account has joined. */
  rooms: string[];
  /** The owner's shared room (#sir). */
  ownerRoom: string;
  /** The lead's direct room with the owner, when one exists. */
  ownerDm?: string;
  /** The work room(s) the account must read and post in. */
  workRooms?: string[];
  /** Where the account asks the owner a question (the owner room or its own DM with the owner). */
  ownerDelivery?: "owner" | "dm";
}

/** One line per missing membership; empty when everything needed is joined. */
export function roomProblems(c: RoomCheck): string[] {
  const out: string[] = [];
  for (const r of c.workRooms ?? []) {
    if (r && !c.rooms.includes(r)) out.push(`${c.who} is not a member of its work room ${r}: it cannot read a worker request posted there or answer it — ask the owner to add ${c.who} to the room`);
  }
  const delivery = c.ownerDelivery === "dm" ? c.ownerDm : c.ownerRoom;
  if (delivery && !c.rooms.includes(delivery)) {
    const alt = c.ownerDelivery === "dm"
      ? ` (it is not a member of the owner's room ${c.ownerRoom} either)`
      : c.ownerDm ? ` (its direct room with the owner ${c.ownerDm} is available)` : " and has no direct room with the owner";
    out.push(`${c.who} is not a member of the owner's room ${delivery}${alt}: a needs_owner question cannot be posted there — ask the owner to add ${c.who} to the room or to open a direct room with it; until then the question is reported in the lead's work room for the superagent to relay`);
  }
  return out;
}
