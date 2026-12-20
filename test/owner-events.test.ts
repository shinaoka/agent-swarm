import { describe, expect, it } from "vitest";
import { appendSharedOwnerEvent, readSharedOwnerEvents } from "../src/owner-events.js";
import { tmp } from "./helpers.js";

describe("the shared owner events of #sir (#207 E)", () => {
  it("keeps the owner's own event once, with its room and thread, for the leads to read", () => {
    const dir = tmp();
    appendSharedOwnerEvent(dir, { event_id: "$a", time: "2026-12-20T00:00:01.000Z", thread: "$t", room: "!sir:x", body: "colmat 0.37.0 を publish してよい" });
    appendSharedOwnerEvent(dir, { event_id: "$a", time: "2026-12-20T00:00:01.000Z", thread: "$t", room: "!sir:x", body: "colmat 0.37.0 を publish してよい" });
    appendSharedOwnerEvent(dir, { event_id: "$b", time: "2026-12-20T00:00:02.000Z", room: "!sir:x", body: "p1.1 OK" });
    expect(readSharedOwnerEvents(dir)).toEqual([
      { event_id: "$a", time: "2026-12-20T00:00:01.000Z", thread: "$t", room: "!sir:x", body: "colmat 0.37.0 を publish してよい" },
      { event_id: "$b", time: "2026-12-20T00:00:02.000Z", room: "!sir:x", body: "p1.1 OK" },
    ]);
    expect(readSharedOwnerEvents(undefined)).toEqual([]);
    expect(readSharedOwnerEvents(tmp())).toEqual([]);
  });
});
