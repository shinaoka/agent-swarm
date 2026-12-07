import { describe, expect, it } from "vitest";
import { appJwt, findInstallation, forgetAppToken, installationToken } from "../src/gh-app.js";
import { generateKeyPairSync } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const creds = { appId: "12345", privateKeyPem: privateKey, apiBase: "https://api.test" };

describe("a GitHub App's installation token", () => {
  it("signs a JWT whose claims GitHub accepts", () => {
    const [h, p] = appJwt(creds, 1_700_000_000_000).split(".");
    const head = JSON.parse(Buffer.from(h.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
    const body = JSON.parse(Buffer.from(p.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
    expect(head).toMatchObject({ alg: "RS256", typ: "JWT" });
    expect(body.iss).toBe("12345");
    expect(body.exp - body.iat).toBeLessThanOrEqual(600); // GitHub's ten-minute ceiling
  });

  it("finds the installation of an owner and caches the token", async () => {
    let minted = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      const u = String(url);
      if (u.includes("/app/installations?")) return new Response(JSON.stringify([{ id: 77, account: { login: "AtelierArith" } }]), { status: 200 });
      if (u.includes("/app/installations/77/access_tokens")) { minted++; return new Response(JSON.stringify({ token: `ghs_${minted}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }), { status: 200 }); }
      return new Response("{}", { status: 404 });
    }) as any;
    try {
      forgetAppToken();
      expect(await findInstallation(creds, "AtelierArith")).toBe("77");
      expect(await installationToken(creds, "AtelierArith")).toBe("ghs_1");
      expect(await installationToken(creds, "AtelierArith")).toBe("ghs_1"); // cached, not minted again
      expect(minted).toBe(1);
      expect(await findInstallation(creds, "nowhere")).toBeUndefined();
    } finally { globalThis.fetch = realFetch; forgetAppToken(); }
  });
});
