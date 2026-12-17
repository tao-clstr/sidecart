// The context every command receives: flags, env, adapters (wrapped for --dry-run), output helpers, secret masking.
import os from "node:os";
import path from "node:path";
import { makeRedactor } from "./redact.js";
import { dryAdapters } from "./adapters.js";

export class CliError extends Error {
  constructor(message, { hint } = {}) { super(message); this.hint = hint; }
}

export function createContext({ flags, env, adapters, io, isTTY, pkgRoot, pkg }) {
  const red = makeRedactor();
  const jsonMode = Boolean(flags.json);
  const write = (line) => (jsonMode ? io.err : io.out)(red.text(line));
  const ctx = {
    flags, env, io, pkgRoot, pkg,
    dryRun: Boolean(flags["dry-run"]),
    interactive: Boolean(isTTY) && !flags.yes && !flags["non-interactive"],
    addSecret: red.add,
    redact: red.text,
    maskDeep: red.deep,
    say: write,
    human: (msg) => write("[HUMAN] " + msg),
    warn: (msg) => write("WARNING: " + msg),
    step: (n, title) => write(`\n== Step ${n}: ${title}`),
    calls: [],
  };
  const real = adapters;
  const used = ctx.dryRun ? dryAdapters(real, ctx) : real;
  ctx.fs = used.fs;
  ctx.prompt = used.prompt;
  ctx.clock = used.clock;
  ctx.runner = used.runner;
  const baseHttp = used.http;
  ctx.http = {
    async request(req) {
      const res = await baseHttp.request(req);
      ctx.calls.push({ method: req.method || "GET", url: req.url, body: ctx.maskDeep(req.json ?? req.form ?? null), status: res.status });
      if (flags.verbose && !ctx.dryRun) write(`${req.method || "GET"} ${req.url} -> ${res.status}`);
      return res;
    },
  };
  ctx.stateDir = flags["state-dir"] || env.SIDECART_STATE_DIR || env.PKG_STATE_DIR || path.join(os.homedir(), ".config", "sidecart");
  return ctx;
}

// Reads a value from flag, then env; in interactive mode asks. `missing` collects what a non-interactive run lacks.
export async function resolveInput(ctx, { flag, env, question, secret = false, validate, def, missing }) {
  let v = (flag && ctx.flags[flag] !== undefined && ctx.flags[flag] !== true ? String(ctx.flags[flag]) : undefined) ?? (env ? ctx.env[env] : undefined);
  if ((v === undefined || v === "") && ctx.interactive && question) {
    for (;;) {
      v = await ctx.prompt.ask(question, { secret, default: def });
      if (!v || !validate || validate(v)) break;
      ctx.say("That value does not look right. Try again.");
    }
  }
  if (v === undefined || v === "") {
    if (def !== undefined && !missing) return def;
    if (missing) { missing.push(env ? env + (flag ? ` (or --${flag})` : "") : "--" + flag); }
    return def;
  }
  if (secret) ctx.addSecret(v);
  if (validate && !validate(v)) throw new CliError(`Invalid value for ${env || "--" + flag}.`);
  return v;
}
