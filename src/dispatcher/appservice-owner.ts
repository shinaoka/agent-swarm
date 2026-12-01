import { AppserviceMatrix, MatrixError } from "../matrix/appservice.js";
import { requireDispatcher } from "./process.js";
import type { CreateProfile, OwnerPort } from "./koushi-owner.js";

/**
 * Slot accounts through the superagent's appservice registration (design: "How agents reach Matrix"): the account of a slot
 * is in the registration's namespace, so there is no password and no sign-up. Making the "profile" of a slot registers it
 * if missing, takes it out of every room but the job's, invites and joins it to the job's rooms (the lead's work room),
 * and logs it in with `m.login.application_service` for the token the worker runner will hold.
 * It implements the dispatcher's `OwnerPort`, so the dispatcher's flow, rollback and book are the same as with Koushi.
 */
export class AppserviceSlots implements OwnerPort {
  private n = 0;
  constructor(private o: { as: AppserviceMatrix; homeserverUrl: string; /** the superagent: inviter of the slots, sender of each job's first message */ superagentId: string }) {
    requireDispatcher("the appservice slot accounts (they hold the superagent's as_token)");
  }

  get homeserverUrl(): string { return this.o.homeserverUrl; }
  get superagentId(): string { return this.o.superagentId; }

  async status() { return { role: "appservice", homeserver: this.o.homeserverUrl, superagent: this.o.superagentId }; }
  async profileList() { return { profiles: [], held_slots: [] as string[] }; }

  async create(p: CreateProfile): Promise<{ profileId: string; accessToken: string }> {
    const as = this.o.as;
    await as.registerUser(p.slotAccount);
    // A reused slot's old token must not keep working (whether or not the previous job's revoke ran, e.g. across a restart).
    await as.logoutUser(p.slotAccount);
    // A reused slot must not stay in the previous job's rooms.
    for (const room of await as.joinedRooms(p.slotAccount)) if (!p.rooms.includes(room)) await as.leave(room, p.slotAccount);
    for (const room of p.rooms) {
      try { await as.invite(room, this.o.superagentId, p.slotAccount); } catch (e) {
        if (!(e instanceof MatrixError && e.status === 403)) throw e; // 403 when it is in the room already (or the superagent is not in it: the join then says which)
      }
      await as.join(room, p.slotAccount);
    }
    return { profileId: `as:${p.slotAccount}:${++this.n}`, accessToken: await as.loginUser(p.slotAccount) };
  }

  async setSenders() {}
  async setRooms() {}
  async setWake() {}
  /**
   * The account stays registered, but every access token it holds is logged out, so an old worker cannot keep talking
   * (the job ended, the worker was killed, or a spawn failed). A reused slot gets a new token, and leaves the old rooms, at its next job.
   * The profile id is `as:<slot account>:<n>`.
   */
  async revoke(profileId: string) {
    const m = /^as:(@.+):\d+$/.exec(profileId);
    if (!m) throw new Error(`not a profile of the appservice slots: ${profileId}`);
    await this.o.as.logoutUser(m[1]);
    return true;
  }

  /** The first message of a job, as the superagent: the thread root the worker's runner follows. Returns its event id. */
  async openJob(roomId: string, body: string, mentions: string[]): Promise<string> {
    return (await this.o.as.send({ roomId, body, mentions, sender: this.o.superagentId })).eventId;
  }

  /** A note in the job's thread as the superagent (the job did not start). */
  async noteInThread(roomId: string, threadRoot: string, body: string, mentions: string[]): Promise<void> {
    await this.o.as.send({ roomId, threadRoot, body, mentions, sender: this.o.superagentId });
  }
}
