import { createSign } from "node:crypto";

/**
 * A GitHub App's installation token, for an organisation that refuses personal tokens altogether (`AtelierArith` forbids
 * both the classic and the fine-grained kind, and allows only an App or an OAuth App: measured 2026-12-08).
 *
 * An App authenticates with a JWT signed by its private key (10 minutes at most), and exchanges it for an installation
 * token that lasts an hour. This mints, caches and refreshes it, so the gh calls of one repository go out as the App.
 */
export interface AppCredentials {
  appId: string;
  /** The `.pem` GitHub generated for the App (PKCS#1 or PKCS#8; the signer takes both). */
  privateKeyPem: string;
  /** The installation to use; found from the owner when absent. */
  installationId?: string;
  /** For tests: an API base other than github.com. */
  apiBase?: string;
}

const b64url = (x: Buffer | string): string => Buffer.from(x).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The App's JWT: `iss` is the App id, and GitHub refuses one that lives longer than ten minutes. */
export function appJwt(c: AppCredentials, now: number = Date.now()): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  // 60 s in the past: a clock that is a little ahead of GitHub's must not make the token "not yet valid".
  const payload = b64url(JSON.stringify({ iat: Math.floor(now / 1000) - 60, exp: Math.floor(now / 1000) + 540, iss: c.appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(signer.sign(c.privateKeyPem))}`;
}

interface Cached { token: string; expiresAt: number; installationId: string }
const cache = new Map<string, Cached>();

/** The installation of `owner` (the App may be installed on several accounts: the account's login is the owner). */
export async function findInstallation(c: AppCredentials, owner: string, now = Date.now()): Promise<string | undefined> {
  const base = c.apiBase ?? "https://api.github.com";
  const res = await fetch(`${base}/app/installations?per_page=100`, { headers: { authorization: `Bearer ${appJwt(c, now)}`, accept: "application/vnd.github+json", "user-agent": "agent-swarm" } });
  if (!res.ok) throw new Error(`GitHub App: installations could not be read (${res.status})`);
  const list = (await res.json()) as any[];
  const hit = list.find((i) => String(i?.account?.login ?? "").toLowerCase() === owner.toLowerCase());
  return hit ? String(hit.id) : undefined;
}

/**
 * An installation token for `owner`, cached until five minutes before it expires. The key is the App id plus the owner, so
 * two Apps (or two installations) never share one.
 */
export async function installationToken(c: AppCredentials, owner: string, now = Date.now()): Promise<string | undefined> {
  const key = `${c.appId}:${owner.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && hit.expiresAt - 5 * 60_000 > now) return hit.token;
  const base = c.apiBase ?? "https://api.github.com";
  const installationId = c.installationId ?? (await findInstallation(c, owner, now));
  if (!installationId) return undefined;
  const res = await fetch(`${base}/app/installations/${installationId}/access_tokens`, { method: "POST", headers: { authorization: `Bearer ${appJwt(c, now)}`, accept: "application/vnd.github+json", "user-agent": "agent-swarm" } });
  // A POST with no body is not what every proxy likes: GitHub accepts it, and so does the fake in the tests.
  if (!res.ok) throw new Error(`GitHub App: an installation token could not be minted (${res.status})`);
  const j = (await res.json()) as any;
  const token = String(j?.token ?? "");
  if (!token) return undefined;
  cache.set(key, { token, expiresAt: Date.parse(String(j?.expires_at ?? "")) || now + 55 * 60_000, installationId: String(installationId) });
  return token;
}

/** Forget a cached token (a test, or a key that changed). */
export const forgetAppToken = (appId?: string): void => { for (const k of [...cache.keys()]) if (!appId || k.startsWith(`${appId}:`)) cache.delete(k); };
