import { AppserviceConfig, LeadConfig, ProjectConfig, leadUserId } from "../config.js";
import { AppserviceMatrix } from "./appservice.js";
import { ConsoleMatrix } from "./console.js";
import { KoushiCli } from "./koushi.js";
import { MatrixPort } from "./types.js";
import { WakeFilter, namespaceRegexes, reEscape, serverNameOf } from "./wake.js";

export interface MatrixChoice {
  project: ProjectConfig;
  stateDir: string;
  /** `--matrix` on the command line; absent: the configuration's `matrix.backend`. */
  override?: string;
  lead?: LeadConfig;
  env?: Record<string, string | undefined>;
  log?: (m: string) => void;
}

/**
 * The Matrix port for this program, chosen by configuration (`matrix.backend`) or the `--matrix` flag, so the Koushi
 * long-poll keeps working until the project's own server is up. The appservice is one registration per resident
 * program: the superagent's owns `@superagent` and the workers' slot accounts (it is the one that places workers),
 * each lead's owns its own id.
 */
export function makeMatrix(c: MatrixChoice): MatrixPort {
  const m = c.project.matrix;
  const kind = c.override ?? m.backend;
  if (kind === "console") return new ConsoleMatrix({ roomId: m.ownerRoom, ownerId: m.ownerId });
  if (kind === "koushi") return new KoushiCli({ command: m.command, accountId: c.lead?.accountId ?? m.accountId });
  if (kind !== "appservice") throw new Error(`--matrix must be koushi, appservice or console, not ${kind}`);
  const a: AppserviceConfig | undefined = m.appservice;
  if (!a) throw new Error("matrix: the appservice needs a [matrix.appservice] block in project.toml");
  const env = c.env ?? process.env;
  const token = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`matrix.appservice: the environment variable ${name} is not set`);
    return v;
  };
  const server = serverNameOf(a.userId);
  const lead = c.lead;
  const selfId = lead ? leadUserId(c.project, lead)! : a.userId;
  const ns = namespaceRegexes(server);
  const listen = lead?.listen ? (() => { const x = /^(.+):(\d{1,5})$/.exec(lead.listen!); if (!x) throw new Error(`lead ${lead.id}: listen must be host:port`); return { host: x[1], port: Number(x[2]) }; })() : a.listen;
  const asPort = new AppserviceMatrix({
    homeserverUrl: a.homeserverUrl, userId: selfId, asToken: token(a.asTokenEnv), hsToken: token(a.hsTokenEnv),
    namespaces: lead ? [reEscape(selfId)] : [reEscape(selfId), ns.workers],
    listen, stateDir: c.stateDir, log: c.log, ownerId: m.ownerId, ...(lead ? {} : { reportsIn: m.ownerRoom }),
    filter: new WakeFilter({
      role: lead ? "lead" : "superagent", selfId, ownerId: m.ownerId, workRooms: (lead?.workRoom ?? m.workRoom) ? [(lead?.workRoom ?? m.workRoom)!] : [],
      askers: lead?.askers, budget: { max: a.wake.max, windowMs: a.wake.windowMinutes * 60_000 },
    }),
  });
  // #244: a sender whose membership lapsed (`leave`) is refused on send; the port can re-join as itself.
  (asPort as any).rejoin = (roomId: string) => asPort.joinRoom(roomId);
  return asPort;
}
