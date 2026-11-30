#!/usr/bin/env node
import { main } from "./main.js";

const r = await main(process.argv.slice(2), process.env);
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.exitCode = r.code;
