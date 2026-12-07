import { readFileSync } from "node:fs";
import { installationToken, type AppCredentials } from "./gh-app.js";
import { setOwnerToken } from "./github.js";

/**
 * Prime the installation tokens an App provides, for the owners the project's repositories belong to, and keep them fresh:
 * a token lives an hour, and the agents run all day (2026-12-08).
 *
 * The configuration is three environment variables, in the same secrets file as everything else:
 *   GH_APP_ID, GH_APP_PRIVATE_KEY_PATH (the `.pem` GitHub generated), and optionally GH_APP_INSTALLATION_ID.
 * An owner that also has GH_TOKEN_<OWNER> keeps that token: a fixed token wins over a minted one.
 */
export function appCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): AppCredentials | undefined {
  const appId = env.GH_APP_ID;
  const path = env.GH_APP_PRIVATE_KEY_PATH;
  if (!appId || !path) return undefined;
  const privateKeyPem = readFileSync(path, "utf8");
  return { appId, privateKeyPem, ...(env.GH_APP_INSTALLATION_ID ? { installationId: env.GH_APP_INSTALLATION_ID } : {}) };
}

/** Mint for each owner that needs it, then refresh every `everyMs` (default 30 minutes). Returns a stop function. */
export async function primeAppTokens(owners: string[], o: { env?: NodeJS.ProcessEnv; everyMs?: number; log?: (m: string) => void } = {}): Promise<() => void> {
  const env = o.env ?? process.env;
  const creds = (() => { try { return appCredentialsFromEnv(env); } catch (e) { o.log?.(`GitHub App: ${(e as Error).message}`); return undefined; } })();
  if (!creds) return () => {};
  let stopped = false;
  const refresh = async () => {
    for (const owner of owners) {
      if (stopped) return;
      if (env[`GH_TOKEN_${owner.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`]) continue;
      try {
        const token = await installationToken(creds, owner);
        if (token) { setOwnerToken(owner, token); o.log?.(`GitHub App: an installation token for ${owner}`); }
      } catch (e) { o.log?.(`GitHub App: ${owner}: ${(e as Error).message}`); }
    }
  };
  await refresh();
  const timer = setInterval(() => { void refresh(); }, o.everyMs ?? 30 * 60_000);
  timer.unref?.();
  return () => { stopped = true; clearInterval(timer); };
}
