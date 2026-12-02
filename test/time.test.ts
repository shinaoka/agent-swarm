import { describe, expect, it } from "vitest";
import { nextAfter } from "../src/cron.js";
import { formatIn, offsetMs } from "../src/time.js";

describe("the project's timezone", () => {
  it("formats an instant with the zone's offset", () => {
    const ms = Date.parse("2026-12-02T03:17:00Z");
    expect(formatIn(ms, "Asia/Tokyo")).toBe("2026-12-02 12:17 +09:00");
    expect(formatIn(ms, "UTC")).toBe("2026-12-02 03:17 +00:00");
    expect(offsetMs(ms, "Asia/Tokyo")).toBe(9 * 3600_000);
  });
  it("evaluates a cron in the zone, not on the machine", () => {
    const after = new Date("2026-12-02T00:00:00Z"); // 09:00 JST
    const next = nextAfter("0 8 * * *", after, "Asia/Tokyo")!;
    expect(next.toISOString()).toBe("2026-12-02T23:00:00.000Z"); // 08:00 JST the next day
    expect(formatIn(next.getTime(), "Asia/Tokyo")).toBe("2026-12-03 08:00 +09:00");
  });
});
