import { describe, expect, it } from "vitest";
import { SendGuard, isAcknowledgement, leadingMentions, withoutMentions } from "../src/chatter.js";

describe("acknowledgements", () => {
  it.each(["Noted.", "@lead-a:x Thanks!", "@superagent:x Got it, thanks.", "OK", "Understood. Will wait.", "Thank you", "Confirmed.", "Roger that.", "Sounds good."])("%s is one", (t) => {
    expect(isAcknowledgement(t)).toBe(true);
  });

  it.each([
    "Noted, but which repo?", // a question
    "Ok. Now run the tests on the branch and report the failures.", // an instruction
    "Done: commit 123dfabdf964c069e9e6b36b159b92266f27b4ea", // a result
    "Thanks, see https://example.test/pr/1", // a link
    "Got it. Please also tag it.", // a request
    "HELLO.md is committed on main and pushed.", // a report
    "Ok, 3 files changed", // a number
    "",
  ])("%s is not", (t) => {
    expect(isAcknowledgement(t)).toBe(false);
  });

  it("the mentions in front are not part of the text", () => {
    expect(leadingMentions("@a:x @b:y hello @c:z")).toEqual(["@a:x", "@b:y"]);
    expect(withoutMentions("@a:x @b:y hello @c:z")).toBe("hello @c:z");
  });
});

describe("the send guard", () => {
  const SA = "@superagent:x", LEAD = "@lead-a:x", OWNER = "@owner:x";
  let now = 1_000_000;
  const guard = () => new SendGuard({ clock: () => new Date(now) });

  it("lets the first message through and refuses the same one again in the same room and thread", () => {
    const g = guard();
    const m = { roomId: "!r", threadRoot: "$t", body: "Step p1.1 is waiting for the worker.", mentions: [] };
    expect(g.check(m)).toEqual({ ok: true });
    expect(g.check({ ...m, body: "  step p1.1 is waiting for the WORKER " })).toMatchObject({ ok: false, kind: "duplicate" });
    expect(g.check({ ...m, mentions: [OWNER] })).toMatchObject({ ok: false, kind: "duplicate" }); // the mentions do not make it new
    expect(g.check({ ...m, threadRoot: "$other" })).toEqual({ ok: true });
    expect(g.check({ ...m, roomId: "!other" })).toEqual({ ok: true });
    expect(g.check({ ...m, body: "Step p1.1 is done." })).toEqual({ ok: true });
  });

  it("forgets after the window", () => {
    const g = guard();
    const m = { roomId: "!r", body: "status", mentions: [] };
    expect(g.check(m).ok).toBe(true);
    now += 31 * 60_000;
    expect(g.check(m).ok).toBe(true);
  });

  it("refuses an acknowledgement to an agent, lets one to the owner or to nobody through", () => {
    const g = guard();
    expect(g.check({ roomId: "!r", body: "Noted, thanks.", mentions: [LEAD] })).toMatchObject({ ok: false, kind: "acknowledgement" });
    expect(g.check({ roomId: "!r", body: "Thanks, got it.", mentions: [SA, OWNER] })).toMatchObject({ ok: false, kind: "acknowledgement" });
    expect(g.check({ roomId: "!r", body: "Noted.", mentions: [OWNER] })).toEqual({ ok: true });
    expect(g.check({ roomId: "!r", body: "Understood.", mentions: [] })).toEqual({ ok: true });
    expect(g.check({ roomId: "!r", body: "Which repository?", mentions: [LEAD] })).toEqual({ ok: true });
  });

  it("a refused message is not remembered", () => {
    const g = guard();
    expect(g.check({ roomId: "!r", body: "Noted.", mentions: [LEAD] }).ok).toBe(false);
    expect(g.check({ roomId: "!r", body: "Noted.", mentions: [] }).ok).toBe(true);
  });
});
