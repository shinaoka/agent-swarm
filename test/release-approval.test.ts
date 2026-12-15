import { describe, expect, it } from "vitest";
import { approvalRefusal, orderFileOf } from "../src/release-approval.js";

describe("a release confirmation covers a crate by name, or by the publication order at the tag (#157)", () => {
  const order = "cbrng\ntenferro-core-ops\ntenferro-linalg\n";

  it("accepts a crate the owner names, and refuses one it does not", async () => {
    expect(await approvalRefusal({ said: "publish cbrng 0.14.0", crate: "cbrng", version: "0.14.0", tag: "v0.14.0" })).toBeUndefined();
    expect(await approvalRefusal({ said: "publish cbrng 0.14.0", crate: "tenferro-linalg", version: "0.14.0", tag: "v0.14.0" }))
      .toMatch(/does not name tenferro-linalg/);
    // the version is always required
    expect(await approvalRefusal({ said: "publish cbrng", crate: "cbrng", version: "0.14.0", tag: "v0.14.0" }))
      .toMatch(/does not name the version/);
  });

  it("accepts a middle crate when the message names the order file at the tag, and refuses one outside it", async () => {
    const said = "publish the release 0.14.0 in the order of scripts/release-order.txt at the tag v0.14.0";
    expect(orderFileOf(said)).toBe("scripts/release-order.txt");
    const readFile = async (path: string) => (path === "scripts/release-order.txt" ? order : undefined);
    expect(await approvalRefusal({ said, crate: "tenferro-core-ops", version: "0.14.0", tag: "v0.14.0", readFile })).toBeUndefined();
    expect(await approvalRefusal({ said, crate: "docker-images", version: "0.14.0", tag: "v0.14.0", readFile }))
      .toMatch(/not in that order at v0.14.0/);
  });
});
