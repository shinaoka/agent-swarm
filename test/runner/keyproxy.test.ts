import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startKeyProxy, type KeyProxy } from "../../src/runner/keyproxy.js";
import { FakeHomeserver } from "../channel/fake-homeserver.js";

const SECRET = "sk-test-SECRET-0123456789";
const FAKE_PI = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));

let upstream: Server, seen: Array<{ method?: string; url?: string; auth?: string; body: string }>, base: string, proxy: KeyProxy | undefined;
beforeEach(async () => {
  seen = [];
  upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, auth: String(req.headers.authorization ?? ""), body });
      if (req.url?.endsWith("/stream")) { res.writeHead(200, { "content-type": "text/event-stream" }); res.write("data: one\n\n"); setTimeout(() => res.end("data: two\n\n"), 20); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, echo: body }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
});
afterEach(async () => { await proxy?.stop(); proxy = undefined; upstream.closeAllConnections(); await new Promise((r) => upstream.close(r)); });

describe("the key proxy", () => {
  it("forwards a request that carries the placeholder, with the real key in the Authorization header and the body intact", async () => {
    proxy = await startKeyProxy({ upstream: base, key: SECRET });
    expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    const r = await fetch(`${proxy.url}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" }, body: '{"model":"m"}' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, echo: '{"model":"m"}' });
    expect(seen).toEqual([{ method: "POST", url: "/v1/chat/completions", auth: `Bearer ${SECRET}`, body: '{"model":"m"}' }]);
    expect(proxy.token).not.toContain(SECRET);
  });

  it("streams the response", async () => {
    proxy = await startKeyProxy({ upstream: base, key: SECRET });
    const r = await fetch(`${proxy.url}/stream`, { headers: { authorization: `Bearer ${proxy.token}` } });
    expect(await r.text()).toBe("data: one\n\ndata: two\n\n");
  });

  it("refuses a request without the placeholder (nothing reaches the upstream) and a path outside the upstream's prefix", async () => {
    const lines: string[] = [];
    proxy = await startKeyProxy({ upstream: base, key: SECRET, log: (l) => lines.push(l) });
    expect((await fetch(`${proxy.url}/models`)).status).toBe(401);
    expect((await fetch(`${proxy.url}/models`, { headers: { authorization: `Bearer ${SECRET}` } })).status).toBe(401); // the real key is not the placeholder either
    expect((await fetch(`${proxy.url}/models`, { headers: { authorization: "Bearer other" } })).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${new URL(proxy.url).port}/admin`, { headers: { authorization: `Bearer ${proxy.token}` } })).status).toBe(404);
    expect(seen).toEqual([]);
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain(proxy.token);
  });

  it("an upstream that is down is a 502, not a hang or a crash", async () => {
    proxy = await startKeyProxy({ upstream: "http://127.0.0.1:1/v1", key: SECRET });
    expect((await fetch(`${proxy.url}/x`, { headers: { authorization: `Bearer ${proxy.token}` } })).status).toBe(502);
  });
});

describe("a pi worker started by the runner", () => {
  let dir: string, hs: FakeHomeserver, child: ReturnType<typeof spawn> | undefined, out = "";
  beforeEach(async () => { dir = mkdtempSync(join(tmpdir(), "keyproxy-")); hs = new FakeHomeserver("!room:test", "tok"); await hs.start(); out = ""; });
  afterEach(async () => { child?.kill("SIGTERM"); await new Promise((r) => setTimeout(r, 100)); await hs.stop(); rmSync(dir, { recursive: true, force: true }); });

  it("has no key in its environment and no key in any file of the slot, and still reaches the provider through the proxy with the key added", async () => {
    // the real runner program, bundled; pi is the fake behind a one-line wrapper
    const bundle = join(dir, "runner.mjs");
    await build({ entryPoints: [fileURLToPath(new URL("../../src/runner/cli.ts", import.meta.url))], bundle: true, platform: "node", format: "esm", outfile: bundle, logLevel: "silent", banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } });
    const wrapper = join(dir, "pi");
    writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_PI}' "$@"\n`);
    chmodSync(wrapper, 0o755);
    const secretFile = join(dir, "secret.txt");
    writeFileSync(secretFile, SECRET);
    const slot = join(dir, "slot");
    mkdirSync(join(slot, ".agent"), { recursive: true });
    const cfgFile = join(slot, ".agent", "runner.json");
    writeFileSync(cfgFile, JSON.stringify({ homeserver: hs.url, user_id: "@w1:test", access_token: "tok", room_id: "!room:test", thread_root: "$root", lead: "@lead:test", allowed_senders: ["@lead:test"], wake_budget: { max: 3, window_seconds: 600 } }), { mode: 0o600 });
    child = spawn(process.execPath, [bundle, "--cli", "pi", "--command", wrapper, "--provider", "ollama-cloud", "--model", "m", "--base-url", base, "--api", "openai-completions", "--api-key-env", "OLLAMA_API_KEY", "--turn-timeout-seconds", "20"], {
      cwd: slot, env: { PATH: process.env.PATH!, OLLAMA_API_KEY: SECRET, FAKE_SECRET_NAME: "OLLAMA_API_KEY", FAKE_SECRET_FILE: secretFile }, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (c) => (out += c));
    child.stderr!.on("data", (c) => (out += c));
    for (let i = 0; i < 600 && hs.syncQueries.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    hs.add("@lead:test", { msgtype: "m.text", body: "KEYS", "m.mentions": { user_ids: ["@w1:test"] }, "m.relates_to": { rel_type: "m.thread", event_id: "$root" } }, "$m1");
    for (let i = 0; i < 1000 && hs.sent.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(hs.sent.length, out).toBe(1);
    const answer = hs.sent[0].body;
    expect(answer).toContain("env_has_key=false");
    expect(answer).toContain("file_has_key=false");
    expect(answer).toContain("base=true");
    expect(answer).toContain("status=200");
    expect(seen).toHaveLength(1);
    expect(seen[0].auth).toBe(`Bearer ${SECRET}`);
    // nothing the runner wrote in the slot, nor its log, holds the key
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    const files = walk(slot);
    expect(files.some((f) => f.endsWith("models.json"))).toBe(true);
    for (const f of files) expect(readFileSync(f, "utf8"), f).not.toContain(SECRET);
    expect(out).not.toContain(SECRET);
    expect(existsSync(join(slot, ".agent", "pi", "models.json")) && statSync(join(slot, ".agent", "pi", "models.json")).mode & 0o777).toBe(0o600);
  }, 30_000);
});
