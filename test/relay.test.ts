import { describe, expect, it } from "vitest";
import { RELAY_PREFIX, relayedBody, relayedFrom } from "../src/matrix/relay.js";

describe("a relayed owner decision (#110)", () => {
  it("is read only from the first line, and the owner's words are kept without the header", () => {
    const body = `${RELAY_PREFIX}$gBbp31UfW5YerMukUDkY194O4iDxiX3Zh77aQ212KJM\n@lead-a:test p496.2 は完了でよいです`;
    expect(relayedFrom(body)).toBe("$gBbp31UfW5YerMukUDkY194O4iDxiX3Zh77aQ212KJM");
    expect(relayedBody(body)).toBe("@lead-a:test p496.2 は完了でよいです");
    // a header that is not the first line is not a relay, and neither is a malformed id
    expect(relayedFrom(`hello\n${RELAY_PREFIX}$abcdefgh`)).toBeUndefined();
    expect(relayedFrom(`${RELAY_PREFIX}not-an-id`)).toBeUndefined();
    expect(relayedFrom("no header at all")).toBeUndefined();
  });
});
