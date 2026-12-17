// Command dispatcher. Returns the process exit code.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, UsageError } from "./args.js";
import { createContext, CliError } from "./context.js";
import { HELP } from "./help.js";
import { setup } from "./setup.js";
import { status } from "./status.js";
import { uninstall } from "./uninstall.js";
import { rollback } from "./rollback.js";
import { testBuy } from "./testbuy.js";

const COMMANDS = { setup, status, uninstall, rollback, "test-buy": testBuy };
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export async function main(argv, { env, adapters, io, isTTY, pkgRoot = PKG_ROOT, nodeVersion } = {}) {
  let parsed;
  try { parsed = parseArgs(argv); } catch (e) { if (e instanceof UsageError) { io.err(e.message + '\nRun "sidecart help".'); return 2; } throw e; }
  const { command, flags } = parsed;
  const pkgText = await adapters.fs.readFile(path.join(pkgRoot, "package.json"));
  const pkg = pkgText ? JSON.parse(pkgText) : { version: "0.0.0" };
  if (!command && flags.version) { io.out(pkg.version); return 0; }
  if (!command || command === "help" || flags.help) { io.out(HELP); return command || flags.help ? 0 : 2; }
  if (!COMMANDS[command]) { io.err(`Unknown command "${command}". Run "sidecart help".`); return 2; }
  const ctx = createContext({ flags, env, adapters, io, isTTY, pkgRoot, pkg });
  ctx.nodeVersion = nodeVersion;
  try {
    return await COMMANDS[command](ctx);
  } catch (e) {
    const msg = ctx.redact(e?.message || String(e));
    io.err("Error: " + msg);
    if (e instanceof CliError && e.hint) io.err(ctx.redact(e.hint));
    else if (!(e instanceof CliError)) io.err(ctx.redact(String(e?.stack || "").split("\n").slice(1, 4).join("\n")));
    return 1;
  }
}
