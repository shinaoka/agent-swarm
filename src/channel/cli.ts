#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadChannelConfig } from "./config.js";
import { WorkerChannel } from "./server.js";

const path = process.argv[2] ?? process.env.WORKER_CHANNEL_CONFIG;
if (!path) {
  process.stderr.write("usage: worker-channel <config.json>   (or set WORKER_CHANNEL_CONFIG)\n");
  process.exit(1);
}
let channel: WorkerChannel;
try {
  channel = new WorkerChannel(loadChannelConfig(path));
} catch (e) {
  process.stderr.write(`worker-channel: ${(e as Error).message}\n`);
  process.exit(2);
}
const ac = new AbortController();
channel.server.onclose = () => ac.abort();
process.on("SIGTERM", () => ac.abort());
await channel.server.connect(new StdioServerTransport());
await channel.run(ac.signal);
// A refused token ends polling, not the session: the tools stay and report their errors.
if (!ac.signal.aborted) await new Promise<void>((res) => ac.signal.addEventListener("abort", () => res()));
process.exit(0);
