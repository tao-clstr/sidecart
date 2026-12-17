// Adapters: every side effect of the CLI goes through one of these five objects, so tests can replace them and --dry-run can wrap them.
//   runner  { run(cmd, args, { cwd, env, input, inherit }) -> { code, stdout, stderr } }
//   http    { request({ method, url, headers, json, form }) -> { status, ok, text, json } }
//   fs      { readFile(path) -> string|null, writeFile(path, text), mkdirp(path), copyDir(src, dst), rm(path), tmpdir(prefix), readdir(path) }
//   prompt  { ask(question, { secret, default }) -> string, confirm(question, default) -> boolean, choose(question, items) -> index }
//   clock   { now() -> Date, sleep(ms) }
import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

export function realAdapters() {
  return { runner: realRunner(), http: realHttp(), fs: realFs(), prompt: realPrompt(), clock: realClock() };
}

function realRunner() {
  return {
    run(cmd, args, { cwd, env, input, inherit } = {}) {
      return new Promise((resolve) => {
        const child = spawn(cmd, args, {
          cwd, env: { ...process.env, ...(env || {}) }, shell: process.platform === "win32",
          stdio: inherit ? "inherit" : ["pipe", "pipe", "pipe"],
        });
        let stdout = "", stderr = "";
        child.stdout?.on("data", (d) => { stdout += d; });
        child.stderr?.on("data", (d) => { stderr += d; });
        child.on("error", (e) => resolve({ code: 127, stdout, stderr: stderr + String(e.message) }));
        child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
        if (!inherit) { if (input !== undefined) child.stdin.write(input); child.stdin.end(); }
      });
    },
  };
}

function realHttp() {
  return {
    async request({ method = "GET", url, headers = {}, json, form }) {
      const h = { ...headers };
      let body;
      if (form) { body = new URLSearchParams(form).toString(); h["content-type"] = "application/x-www-form-urlencoded"; }
      else if (json !== undefined) { body = JSON.stringify(json); h["content-type"] = "application/json"; }
      const res = await fetch(url, { method, headers: h, body, signal: AbortSignal.timeout(30000), redirect: "manual" });
      const text = await res.text();
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* not json */ }
      return { status: res.status, ok: res.ok, text, json: parsed };
    },
  };
}

function realFs() {
  return {
    async readFile(p) { try { return await fsp.readFile(p, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; } },
    async writeFile(p, text, { mode } = {}) { await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, text, { mode }); },
    async mkdirp(p) { await fsp.mkdir(p, { recursive: true }); },
    async copyDir(src, dst) { await fsp.cp(src, dst, { recursive: true }); },
    async rm(p) { await fsp.rm(p, { recursive: true, force: true }); },
    async tmpdir(prefix) { return fsp.mkdtemp(path.join(os.tmpdir(), prefix)); },
    async readdir(p) { try { return await fsp.readdir(p); } catch (e) { if (e.code === "ENOENT") return []; throw e; } },
  };
}

function realClock() {
  return { now: () => new Date(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
}

function realPrompt() {
  const open = () => readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const askLine = (question, secret) => new Promise((resolve) => {
    const rl = open();
    if (secret) {
      rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(s); else if (s.includes("\n")) process.stdout.write("\n"); };
    }
    rl.question(question, (a) => { rl.close(); resolve(a.trim()); });
  });
  return {
    async ask(question, { secret = false, default: def } = {}) {
      const a = await askLine(question + (def ? ` [${def}] ` : " "), secret);
      return a || def || "";
    },
    async confirm(question, def = false) {
      const a = (await askLine(question + (def ? " [Y/n] " : " [y/N] "), false)).toLowerCase();
      return a === "" ? def : a === "y" || a === "yes";
    },
    async choose(question, items) {
      items.forEach((it, i) => process.stdout.write(`  ${i + 1}) ${it}\n`));
      for (;;) {
        const n = Number(await askLine(question + " ", false));
        if (Number.isInteger(n) && n >= 1 && n <= items.length) return n - 1;
      }
    },
  };
}

// ---- dry run -------------------------------------------------------------------------------------------------------------------
// Wraps the injected adapters: nothing reaches the network, the shell or the disk. Each call is printed (secrets masked) and answered by a
// plausible fake so every step can run in sequence. Reads of existing files still go through (templates, local state).
export function dryAdapters(real, ctx) {
  const show = (line) => ctx.say("[dry-run] " + line);
  const fakeId = "00000000000000000000000000000000";
  return {
    runner: {
      async run(cmd, args, opts = {}) {
        show("$ " + ctx.redact([cmd, ...args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")) + (opts.cwd ? `   (cwd ${opts.cwd})` : ""));
        if (opts.input !== undefined) {
          let shown;
          try { shown = JSON.stringify(ctx.maskDeep(JSON.parse(opts.input))); } catch { shown = ctx.redact(opts.input).slice(0, 200); }
          show("  stdin: " + shown);
        }
        return fakeCommand(args, fakeId);
      },
    },
    http: {
      async request(req) {
        show(req.method + " " + req.url);
        const headers = ctx.maskDeep(req.headers || {});
        if (Object.keys(headers).length) show("  headers: " + JSON.stringify(headers));
        if (req.json !== undefined) show("  body: " + JSON.stringify(clip(ctx.maskDeep(req.json))));
        if (req.form) show("  form: " + JSON.stringify(ctx.maskDeep(req.form)));
        const out = fakeHttp(req);
        return { status: out.status ?? 200, ok: (out.status ?? 200) < 400, text: JSON.stringify(out.body ?? {}), json: out.body ?? {} };
      },
    },
    fs: {
      readFile: (p) => real.fs.readFile(p),
      readdir: (p) => real.fs.readdir(p),
      async writeFile(p, text) { show(`write ${p} (${Buffer.byteLength(String(text))} bytes)`); },
      async mkdirp(p) { show("mkdir -p " + p); },
      async copyDir(a, b) { show(`copy ${a} -> ${b}`); },
      async rm(p) { show("remove " + p); },
      async tmpdir(prefix) { return path.join(os.tmpdir(), prefix + "dry-run"); },
    },
    prompt: real.prompt,
    clock: { now: () => real.clock.now(), sleep: async () => {} },
  };
}

// Long strings (a whole theme snippet) are cut in the printout; the real call sends them in full.
function clip(v) {
  if (typeof v === "string") return v.length > 160 ? v.slice(0, 160) + `... (${v.length} chars)` : v;
  if (Array.isArray(v)) return v.map(clip);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x)]));
  return v;
}

function fakeCommand(args, fakeId) {
  const j = args.join(" ");
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  if (/\bwhoami\b/.test(j)) return ok(JSON.stringify({ loggedIn: true, authType: "OAuth Token", accounts: [{ name: "Example account", id: fakeId }] }));
  if (/--version/.test(j)) return ok("4.0.0 (dry-run)");
  if (/kv namespace create/.test(j)) return ok(`Success!\nAdd the following to your configuration file in your kv_namespaces array:\n[[kv_namespaces]]\nbinding = "PLANS"\nid = "${fakeId}"\n`);
  if (/pages deploy/.test(j)) { const n = args[args.indexOf("--project-name") + 1] || "relay"; return ok(`Deployment complete! Take a peek over at https://dryrun.${n}.pages.dev`); }
  if (/\bdeploy\b/.test(j)) { const n = args[args.indexOf("--name") + 1] || "worker"; return ok(`Deployed ${n} triggers\n  https://${n}.example-subdomain.workers.dev`); }
  if (/versions list/.test(j)) return ok(JSON.stringify([{ id: "dry-run-version-2", number: 2, metadata: { created_on: "2026-12-17T10:05:00Z" } }, { id: "dry-run-version-1", number: 1, metadata: { created_on: "2026-12-17T10:00:00Z" } }]));
  if (/auth token/.test(j)) return ok(JSON.stringify({ type: "oauth", token: "dry-run-cloudflare-token" }));
  return ok("");
}

function fakeHttp({ method, url, json, form }) {
  const u = new URL(url);
  const p = u.pathname;
  if (u.hostname.endsWith("whop.com")) {
    if (method === "POST" && p.endsWith("/webhooks")) return { body: { id: "hook_DRYRUN", url: json?.url, enabled: true, events: json?.events, webhook_secret: "ws_dryrun_" + "0".repeat(16) } };
    if (method === "GET" && /\/webhooks\/[^/]+$/.test(p)) return { body: { id: p.split("/").pop(), enabled: true, consecutive_failures: 0, events: ["payment.succeeded", "refund.created", "refund.updated"] } };
    if (method === "DELETE") return { body: { deleted: true, id: p.split("/").pop() } };
    if (method === "POST" && p.endsWith("/products")) return { body: { id: "prod_DRYRUN", title: json?.title, visibility: json?.visibility, collect_shipping_address: json?.collect_shipping_address } };
    if (p.endsWith("/products")) return { body: { data: [{ id: "prod_DRYRUN", title: "Checkout (hidden)", collect_shipping_address: true }] } };
    if (p.endsWith("/accounts/me")) return { body: { id: "biz_DRYRUN", title: "Example business" } };
    if (method === "POST" && p.endsWith("/domains")) return { body: { id: "dom_DRYRUN", domain: json?.domain, apple_pay: { state: "pending" } } };
    if (method === "GET" && p.endsWith("/domains")) return { body: { data: [{ id: "dom_DRYRUN", domain: u.searchParams.get("domain"), apple_pay: { state: "pending" } }] } };
    if (/\/domains\/[^/]+$/.test(p)) return { body: { id: "dom_DRYRUN", status: "ready", apple_pay: { state: "ready" } } };
  }
  if (p === "/admin/oauth/access_token") return { body: { access_token: "shpat_dryrun0000000000", scope: "read_products,read_discounts,write_orders,read_orders,read_themes,write_themes,read_markets", expires_in: 86399 } };
  if (p.endsWith("/graphql.json")) {
    const q = String(json?.query || "");
    if (q.includes("themeFilesUpsert")) return { body: { data: { themeFilesUpsert: { upsertedThemeFiles: [], userErrors: [] } } } };
    if (q.includes("themeFilesDelete")) return { body: { data: { themeFilesDelete: { deletedThemeFiles: [], userErrors: [] } } } };
    if (q.includes("themes(")) return { body: { data: { themes: { nodes: [{ id: "gid://shopify/OnlineStoreTheme/1001", name: "Draft copy", role: "UNPUBLISHED" }, { id: "gid://shopify/OnlineStoreTheme/1000", name: "Live theme", role: "MAIN" }] } } } };
    if (q.includes("files(")) return { body: { data: { theme: { id: "gid://shopify/OnlineStoreTheme/1001", files: { nodes: [{ filename: "layout/theme.liquid", body: { content: "<html>\n<head>{{ content_for_header }}</head>\n<body>\n{{ content_for_layout }}\n</body>\n</html>\n" } }] } } } } };
    if (q.includes("markets(")) return { body: { data: { markets: { nodes: [{ id: "gid://shopify/Market/1", name: "Primary" }] } } } };
    if (q.includes("shop")) return { body: { data: { shop: { name: "Example Shop", currencyCode: "EUR", primaryDomain: { url: "https://example.com" } } } } };
    return { body: { data: {} } };
  }
  if (p === "/api/health") return { body: { ok: true, mode: "test" } };
  if (u.hostname === "api.cloudflare.com") return { body: { success: true, result: [] } };
  return { body: {} };
}
