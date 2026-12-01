import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

export interface KeyProxyOptions {
  /** The provider's base URL, e.g. `https://ollama.com/v1`. Only this origin and path prefix are ever contacted. */
  upstream: string;
  /** The real key. It is added to every forwarded request and is held nowhere else. */
  key: string;
  /** How the key is sent: `authorization: Bearer <key>` (the default) or the named header with the bare key. */
  header?: string;
  /** Called with a line per request (method, path, status), never with a header or a key. */
  log?: (line: string) => void;
  fetchFn?: typeof fetch;
}

export interface KeyProxy {
  /** `http://127.0.0.1:<port><upstream path>`: what the worker is given as its base URL. */
  url: string;
  /** The placeholder key the worker is given. The proxy forwards only requests that carry it. */
  token: string;
  stop(): Promise<void>;
}

const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length", "authorization", "x-api-key", "accept-encoding"]);

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * A localhost proxy for one worker: the worker's CLI calls its model through it with a placeholder key, and the proxy adds
 * the real key on the way out. The worker never has the key: not in its environment, not in a file of its slot.
 * It forwards to one upstream only (same origin, same path prefix), listens on 127.0.0.1 and answers only a request that
 * carries the placeholder, so another process of the machine cannot borrow it.
 */
export async function startKeyProxy(o: KeyProxyOptions): Promise<KeyProxy> {
  const up = new URL(o.upstream);
  if (up.protocol !== "https:" && up.protocol !== "http:") throw new Error(`key proxy: not an http(s) upstream: ${o.upstream}`);
  const prefix = up.pathname.replace(/\/$/, "");
  const token = `proxy-${randomBytes(18).toString("base64url")}`;
  const doFetch = o.fetchFn ?? fetch;
  const log = o.log ?? (() => {});

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = req.url ?? "/";
    const given = String(req.headers["authorization"] ?? "").replace(/^Bearer\s+/i, "") || String(req.headers["x-api-key"] ?? "");
    if (!same(given, token)) {
      log(`${req.method} ${path} -> 401 (not the proxy's placeholder)`);
      res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
      return;
    }
    if (path !== prefix && !path.startsWith(`${prefix}/`) && !path.startsWith(`${prefix}?`)) {
      log(`${req.method} ${path} -> 404 (outside ${prefix})`);
      res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    if (o.header) headers.set(o.header, o.key); else headers.set("authorization", `Bearer ${o.key}`);
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const ctl = new AbortController();
    res.on("close", () => { if (!res.writableEnded) ctl.abort(); });
    try {
      const r = await doFetch(`${up.origin}${path}`, { method: req.method, headers, signal: ctl.signal, ...(hasBody ? { body: Readable.toWeb(req) as any, duplex: "half" } : {}) } as RequestInit);
      log(`${req.method} ${path} -> ${r.status}`);
      const out: Record<string, string> = {};
      r.headers.forEach((v, k) => { if (!HOP.has(k) && k !== "content-encoding") out[k] = v; });
      res.writeHead(r.status, out);
      if (!r.body) { res.end(); return; }
      Readable.fromWeb(r.body as any).on("error", () => res.destroy()).pipe(res);
    } catch (e) {
      log(`${req.method} ${path} -> 502 ${(e as Error).name}`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end('{"error":"upstream unreachable"}'); else res.destroy();
    }
  };

  const server: Server = createServer((req, res) => { void handle(req, res); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}${prefix}`, token,
    stop: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
