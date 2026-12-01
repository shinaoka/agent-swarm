import { join } from "node:path";
import { readJsonStrict, writeJson } from "./util.js";

/** Small program state that is not memory: cursors, scheduler bookkeeping. One JSON file each, in the state directory. */
export class JsonState<T extends object> {
  private data: T;
  constructor(private path: string, init: T) {
    this.data = readJsonStrict<T>(path, init);
  }
  get value(): T {
    return this.data;
  }
  save(): void {
    writeJson(this.path, this.data);
  }
}

export interface CursorData {
  /** Last committed position of the mention feed. */
  feed?: string;
  /** Last Matrix event handled per thread. */
  threads: Record<string, string>;
  /** Event ids already handled, newest last; keeps a replayed feed from running twice. */
  handled: string[];
}
export const cursorState = (stateDir: string) => new JsonState<CursorData>(join(stateDir, "cursors.json"), { threads: {}, handled: [] });

export interface JobData { jobs: Record<string, { lastFire?: string; failures: number }> }
export const jobState = (stateDir: string) => new JsonState<JobData>(join(stateDir, "jobs.json"), { jobs: {} });

export interface SpendData {
  /** The UTC day the figures belong to. */
  day: string;
  cost: number;
  /** The owner has been told today that the ceiling was reached. */
  notified: boolean;
  /** Without a shared directory: the project ceiling's notice has been given today. */
  projectNotified?: boolean;
  /** Subagents started today, per thread (`system` when there is none). */
  subagents: Record<string, number>;
}
export const spendState = (stateDir: string) => new JsonState<SpendData>(join(stateDir, "spend.json"), { day: "", cost: 0, notified: false, subagents: {} });
