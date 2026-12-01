#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadChannelConfig } from "./config.js";
import { MatrixTools } from "./server.js";

const path = process.argv[2] ?? process.env.WORKER_CHANNEL_CONFIG;
if (!path) {
  process.stderr.write("usage: matrix-tools <config.json>   (or set WORKER_CHANNEL_CONFIG)\n");
  process.exit(1);
}
let tools: MatrixTools;
try {
  tools = new MatrixTools(loadChannelConfig(path));
} catch (e) {
  process.stderr.write(`matrix-tools: ${(e as Error).message}\n`);
  process.exit(2);
}
tools.server.onclose = () => process.exit(0);
process.on("SIGTERM", () => process.exit(0));
await tools.server.connect(new StdioServerTransport());
