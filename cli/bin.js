#!/usr/bin/env node
// Entry point: wires the real adapters (child processes, fetch, file system, prompts) and runs the command.
import { main } from "./src/main.js";
import { realAdapters } from "./src/adapters.js";

const code = await main(process.argv.slice(2), {
  env: process.env,
  adapters: realAdapters(),
  io: { out: (s) => process.stdout.write(s + "\n"), err: (s) => process.stderr.write(s + "\n") },
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
});
process.exitCode = code;
