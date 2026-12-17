// Wrangler wrappers and parsers for its human-readable output (the exact format of some commands is not documented: parse defensively).
import { CliError } from "./context.js";

export function wranglerBase(ctx) {
  const own = ctx.env.SIDECART_WRANGLER;
  return own ? [own] : ["npx", "--yes", "wrangler@4"];
}

export async function wr(ctx, args, opts = {}) {
  const [cmd, ...pre] = wranglerBase(ctx);
  const env = {};
  for (const k of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL"]) if (ctx.env[k]) env[k] = ctx.env[k];
  return ctx.runner.run(cmd, [...pre, ...args], { ...opts, env: { ...env, ...(opts.env || {}) } });
}

export async function wrOk(ctx, args, opts, what) {
  const r = await wr(ctx, args, opts);
  if (r.code !== 0) throw new CliError(`${what || "wrangler " + args.slice(0, 2).join(" ")} failed (exit ${r.code}).`, { hint: ctx.redact((r.stderr || r.stdout || "").trim().slice(-600)) });
  return r;
}

// `wrangler kv namespace create` prints a toml block (`id = "..."`), or a json/jsonc block (`"id": "..."`), or json on its own.
export function parseKvId(out) {
  const s = String(out ?? "");
  try {
    const j = JSON.parse(s);
    const id = j?.id ?? j?.result?.id ?? (Array.isArray(j) ? j.find((x) => x?.id)?.id : undefined) ?? j?.kv_namespaces?.[0]?.id;
    if (id) return String(id);
  } catch { /* not pure json */ }
  const m = /["']?\bid["']?\s*[=:]\s*["']([A-Za-z0-9]{16,64})["']/.exec(s);
  return m ? m[1] : null;
}

export function parseKvListId(out, title) {
  try {
    const list = JSON.parse(out);
    const hit = (Array.isArray(list) ? list : []).find((x) => x?.title === title || x?.title?.endsWith("-" + title));
    return hit?.id ?? null;
  } catch { return null; }
}

export const parseWorkersDevUrl = (out) => /https:\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.workers\.dev/.exec(String(out ?? ""))?.[0] ?? null;
export const parsePagesUrl = (out) => /https:\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.pages\.dev/.exec(String(out ?? ""))?.[0] ?? null;

// Version ids, newest first. Sorted by creation date when present, otherwise by version number.
export function parseVersionIds(out) {
  let list;
  try { const j = JSON.parse(out); list = Array.isArray(j) ? j : j?.versions ?? j?.result ?? []; } catch { return []; }
  const when = (v) => Date.parse(v?.metadata?.created_on ?? v?.created_on ?? "") || 0;
  const arr = list.filter((v) => v?.id);
  arr.sort((a, b) => (when(b) - when(a)) || ((b.number ?? 0) - (a.number ?? 0)));
  return arr.map((v) => v.id);
}

const toml = (v) => String(v ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n");

// Fills every {{TOKEN}} of a wrangler template. TOKEN itself is only mentioned in a comment of the templates and is left alone.
export function renderTemplate(tpl, vars, { escape = toml } = {}) {
  return tpl.replace(/\{\{([A-Z0-9_]+)\}\}/g, (all, key) => {
    if (key === "TOKEN") return all;
    if (!(key in vars)) throw new CliError(`Template token {{${key}}} has no value (the CLI and the templates are out of sync).`);
    return escape(vars[key]);
  });
}

// Top-level keys must come before the first [table]: the custom domain route is inserted there.
export function addCustomDomainRoute(config, host) {
  const line = `routes = [{ pattern = "${toml(host)}", custom_domain = true }]\n`;
  const i = config.search(/^\[/m);
  return i === -1 ? config + "\n" + line : config.slice(0, i) + line + "\n" + config.slice(i);
}
