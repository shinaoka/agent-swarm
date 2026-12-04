import { describe, expect, it } from "vitest";

describe("a homeserver without /relations", () => {
  it("reads the thread from the room's recent messages instead", async () => {
    const { MatrixClient } = await import("../../src/channel/matrix.js");
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      const u = String(url);
      calls.push(u);
      const res = (status: number, obj: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(obj) }) as any;
      if (u.includes("/relations/")) return res(404, { errcode: "M_UNRECOGNIZED" });
      if (u.includes("/event/")) return res(200, { event_id: "$root", type: "m.room.message", sender: "@a:x", origin_server_ts: 1, content: { body: "root" } });
      if (u.includes("/messages")) return res(200, { chunk: [
        { event_id: "$r2", type: "m.room.message", sender: "@b:x", origin_server_ts: 3, content: { body: "in thread", "m.relates_to": { rel_type: "m.thread", event_id: "$root" } } },
        { event_id: "$other", type: "m.room.message", sender: "@c:x", origin_server_ts: 2, content: { body: "elsewhere" } },
      ] });
      return res(500, {});
    }) as any;
    const c = new MatrixClient({ homeserver: "http://h", roomId: "!r:x", threadRoot: "$root", userId: "@w:x", accessToken: "t" } as any, fetchImpl);
    const evs = await c.readThread(10);
    expect(evs.map((e) => e.event_id)).toEqual(["$root", "$r2"]);
    expect(calls.some((u) => u.includes("/messages"))).toBe(true);
  });
});
