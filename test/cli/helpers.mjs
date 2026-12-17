// Shared simulation for the CLI tests: in-memory file system, a fake wrangler, fake Whop, Shopify and Cloudflare APIs.
// Nothing here touches the network, spawns a process or writes outside memory.
import path from "node:path";
import fsp from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { main } from "../../cli/src/main.js";

export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const STATE_DIR = "/virtual/state";
export const KEYS = { whop: "whop_test_dummy_key_123", clientId: "client_id_dummy", clientSecret: "shpss_dummy_client_secret", cf: "cf_dummy_token_456" };
export const BASE_ENV = {
  WHOP_API_KEY: KEYS.whop, SHOPIFY_STORE: "my-shop.myshopify.com", SHOPIFY_CLIENT_ID: KEYS.clientId, SHOPIFY_CLIENT_SECRET: KEYS.clientSecret,
  WHOP_COMPANY_ID: "biz_XXXX", WHOP_PRODUCT_ID: "prod_XXXX", CLOUDFLARE_API_TOKEN: KEYS.cf, PKG_STATE_DIR: STATE_DIR,
};
export const ORIGINAL_LAYOUT = "<!doctype html>\r\n<html>\r\n<head>\t{{ content_for_header }}</head>\r\n<body>\r\n  {{ content_for_layout }} é\r\n</body>\r\n</html>\r\n";
export const WEBHOOK_SECRET = "ws_simulated_webhook_secret_abcdef";

export function makeSim(opts = {}) {
  const sim = {
    files: new Map(), runs: [], http: [], events: [], secretsSet: {},
    webhookStatus: opts.webhookStatus ?? 200, accessDenied: Boolean(opts.accessDenied), tokenError: opts.tokenError ?? null,
    kvFormat: opts.kvFormat ?? "toml", zone: opts.zone ?? false, loggedIn: opts.loggedIn ?? true, domainExists: Boolean(opts.domainExists),
    themes: opts.themes ?? [{ id: "gid://shopify/OnlineStoreTheme/2002", name: "Draft copy", role: "UNPUBLISHED" }, { id: "gid://shopify/OnlineStoreTheme/2001", name: "Live theme", role: "MAIN" }],
    themeFiles: new Map(Object.entries(opts.themeFiles ?? { "layout/theme.liquid": ORIGINAL_LAYOUT })),
    shopCurrency: opts.shopCurrency ?? "EUR", healthOk: opts.healthOk ?? true, mode: opts.mode ?? "test",
    productList: opts.productList, productCreateStatus: opts.productCreateStatus ?? 200, productCreates: [],
    domainStates: opts.domainStates ?? ["pending", "ready"], duplicates: [], cloudflareCalls: [], payments: opts.payments ?? [], refunds: [], shopifyRefund: opts.shopifyRefund ?? true, deniedScope: opts.deniedScope, prompts: opts.prompts ?? [], versions: opts.versions ?? ["v3-new", "v2-prev", "v1-old"],
  };
  const log = (e) => sim.events.push(e);

  const fs = {
    async readFile(p) {
      if (sim.files.has(p)) return sim.files.get(p);
      if (p.startsWith(PKG_ROOT)) { try { return await fsp.readFile(p, "utf8"); } catch { return null; } }
      return null;
    },
    async writeFile(p, text) { sim.files.set(p, String(text)); log({ k: "write", p }); },
    async mkdirp() {},
    async copyDir(a, b) { log({ k: "copy", a, b }); },
    async rm(p) { for (const k of [...sim.files.keys()]) if (k === p || k.startsWith(p + "/")) sim.files.delete(k); log({ k: "rm", p }); },
    async tmpdir() { return "/virtual/tmp/sidecart-1"; },
    async readdir(p) { return [...sim.files.keys()].filter((k) => path.dirname(k) === p).map((k) => path.basename(k)); },
  };

  const runner = {
    async run(cmd, args, o = {}) {
      const j = args.join(" ");
      sim.runs.push({ cmd, args, input: o.input, cwd: o.cwd });
      log({ k: "run", j });
      const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
      if (j.includes("--version")) return ok("4.1.0");
      if (j.includes("whoami")) return sim.loggedIn ? ok(JSON.stringify({ loggedIn: true, accounts: [{ id: "acc_sim_1", name: "Sim Account" }] })) : { code: 1, stdout: "", stderr: "not authenticated" };
      if (j.startsWith("login") || j.includes(" login")) { sim.loggedIn = true; return ok(); }
      if (j.includes("kv namespace create")) {
        const id = "abcdef0123456789abcdef0123456789";
        return ok(sim.kvFormat === "toml"
          ? `⛅️ wrangler\nCreating namespace with title "x"\n✨ Success!\nAdd the following to your configuration file in your kv_namespaces array:\n[[kv_namespaces]]\nbinding = "PLANS"\nid = "${id}"\n`
          : sim.kvFormat === "jsonc"
            ? `✨ Success!\n"kv_namespaces": [\n  {\n    "binding": "PLANS",\n    "id": "${id}"\n  }\n]\n`
            : JSON.stringify({ binding: "PLANS", id }));
      }
      if (j.includes("kv namespace delete")) return ok("deleted");
      if (/\bdeploy\b/.test(j) && !j.includes("pages")) return ok("Uploaded\nDeployed sim triggers\n  https://sim-worker.example-sub.workers.dev\nCurrent Version ID: v3-new");
      if (j.includes("secret bulk")) { Object.assign(sim.secretsSet, JSON.parse(o.input)); return ok("Success"); }
      if (j.includes("versions list")) return ok(JSON.stringify(sim.versions.map((id, n) => ({ id, number: sim.versions.length - n, metadata: { created_on: new Date(2026, 11, 17, 10, sim.versions.length - n).toISOString() } }))));
      if (j.includes("auth token")) return ok(JSON.stringify({ token: "oauth_sim_token" }));
      if (j.includes("pages project create")) return ok("Created");
      if (j.includes("pages deploy")) return ok("Take a peek over at https://abc123.sim-relay.pages.dev");
      return ok("");
    },
  };

  const json = (status, body) => ({ status, ok: status < 400, text: JSON.stringify(body), json: body });
  const http = {
    async request(req) {
      sim.http.push({ method: req.method || "GET", url: req.url, json: req.json, form: req.form, headers: req.headers });
      log({ k: "http", m: req.method || "GET", url: req.url });
      const u = new URL(req.url);
      const p = u.pathname, m = req.method || "GET";
      if (p === "/admin/oauth/access_token") {
        if (sim.tokenError) return json(400, { error: sim.tokenError, error_description: "nope" });
        return json(200, { access_token: "shpat_sim_access_token_1", scope: "read_products,read_discounts,write_orders,read_orders,read_themes,write_themes,read_markets", expires_in: 86399 });
      }
      if (p.endsWith("/graphql.json")) {
        const q = req.json.query, v = req.json.variables || {};
        if (q.includes("themeFilesUpsert")) {
          if (sim.accessDenied) return json(200, { errors: [{ message: "Access denied for themeFilesUpsert field.", extensions: { code: "ACCESS_DENIED" } }], data: null });
          for (const f of v.files) sim.themeFiles.set(f.filename, f.body.value);
          return json(200, { data: { themeFilesUpsert: { upsertedThemeFiles: v.files.map((f) => ({ filename: f.filename })), userErrors: [] } } });
        }
        if (q.includes("orders(first")) { const tag = String(v.q).match(/whop-(pay_\w+)/)?.[0]; return json(200, { data: { orders: { nodes: tag ? [{ id: "gid://shopify/Order/1", name: "#1001", tags: ["whop", tag, "sidecart-test"], refunds: sim.shopifyRefund ? [{ id: "R1", note: "Whop rf_1" }] : [] }] : [] } } }); }
        if (q.includes("themeDuplicate")) {
          const n = "gid://shopify/OnlineStoreTheme/" + (3000 + sim.duplicates.length);
          sim.duplicates.push({ id: v.id, name: v.name });
          sim.themes.push({ id: n, name: v.name, role: "UNPUBLISHED" });
          sim.themeFiles = sim.themeFiles; // the copy starts from the same files in this simulation
          return json(200, { data: { themeDuplicate: { newTheme: { id: n, name: v.name, role: "UNPUBLISHED", processing: true }, userErrors: [] } } });
        }
        if (q.includes("processing") && q.includes("theme(id")) return json(200, { data: { theme: { id: v.id, role: "UNPUBLISHED", processing: false } } });
        if (q.includes("themeFilesDelete")) { for (const f of v.files) sim.themeFiles.delete(f); return json(200, { data: { themeFilesDelete: { deletedThemeFiles: v.files.map((f) => ({ filename: f })), userErrors: [] } } }); }
        if (q.includes("themes(")) return json(200, { data: { themes: { nodes: sim.themes } } });
        if (q.includes("files(")) return json(200, { data: { theme: { id: v.id, files: { nodes: v.names.filter((n) => sim.themeFiles.has(n)).map((n) => ({ filename: n, body: { content: sim.themeFiles.get(n) } })) } } } });
        if (q.includes("markets(")) return json(200, { data: { markets: { nodes: [{ id: "gid://shopify/Market/1", name: "Primary" }] } } });
        if (q.includes("shop")) return json(200, { data: { shop: { name: "Sim Shop", currencyCode: sim.shopCurrency, primaryDomain: { url: "https://shop.example.com" } } } });
      }
      if (u.hostname.endsWith("whop.com")) {
        if (m === "POST" && p.endsWith("/webhooks")) {
          if (sim.webhookStatus !== 200) return json(sim.webhookStatus, { error: { message: "conflict" } });
          return json(200, { id: "hook_SIM1", url: req.json.url, enabled: true, webhook_secret: WEBHOOK_SECRET });
        }
        if (m === "GET" && /\/webhooks\/hook_/.test(p)) return json(200, { id: "hook_SIM1", enabled: true, consecutive_failures: 0 });
        if (m === "DELETE" && /\/webhooks\/hook_/.test(p)) return json(200, { deleted: true, id: "hook_SIM1" });
        if (m === "POST" && p.endsWith("/products")) { sim.productCreates.push({ body: req.json, headers: req.headers }); return sim.productCreateStatus !== 200 ? json(sim.productCreateStatus, { error: { message: "no" } }) : json(200, { id: "prod_SIMNEW", title: req.json.title }); }
        if (sim.deniedScope && m === "GET" && p.endsWith("/" + sim.deniedScope.path)) return json(403, { error: { message: `Company API key is not authorized for the ${sim.deniedScope.scope} scope.` } });
        if (p.endsWith("/products")) { sim.productListUrl = req.url; return json(200, { data: sim.productList ?? [{ id: "prod_SIMLIST", title: "x", collect_shipping_address: true }] }); }
        if (m === "GET" && p.endsWith("/payments") && !sim.deniedScope) return json(200, { data: sim.payments });
        if (m === "POST" && /\/payments\/[^/]+\/refund$/.test(p)) { sim.refunds.push({ id: p.split("/").at(-2), headers: req.headers }); return json(200, { id: p.split("/").at(-2), status: "refunded" }); }
        if (m === "GET" && (p.endsWith("/payments") || p.endsWith("/webhooks"))) { if (sim.deniedScope && p.endsWith("/" + sim.deniedScope.path)) return json(403, { error: { message: `Company API key is not authorized for the ${sim.deniedScope.scope} scope.` } }); return json(200, { data: [] }); }
        if (p.endsWith("/accounts/me")) return json(200, { id: "biz_SIMLIST", title: "Sim business" });
        if (m === "POST" && p.endsWith("/domains")) return sim.domainExists ? json(409, { error: { message: "exists" } }) : json(200, { id: "dom_SIM", apple_pay: { state: "pending" } });
        if (m === "GET" && p.endsWith("/domains")) return json(200, { data: [{ id: "dom_SIM" }] });
        if (m === "POST" && /\/domains\/[^/]+\/check$/.test(p)) { const s = sim.domainStates.length > 1 ? sim.domainStates.splice(1, 1)[0] : sim.domainStates[0]; return json(200, { id: "dom_SIM", apple_pay: { state: s } }); }
        if (m === "PATCH" && p.includes("/domains/")) return json(200, { id: "dom_SIM", apple_pay: { state: "pending" } });
        if (m === "GET" && p.includes("/domains/")) { const s = sim.domainStates.length > 1 ? sim.domainStates.splice(1, 1)[0] : sim.domainStates[0]; return json(200, { id: "dom_SIM", apple_pay: { state: s } }); }
      }
      if (u.hostname === "api.cloudflare.com") {
        if (m === "POST" && /\/pages\/projects\/[^/]+\/domains$/.test(p)) { sim.cloudflareCalls.push({ url: req.url, json: req.json }); return json(200, { success: true, result: { name: req.json.name, status: "pending" } }); }
        return json(200, { success: true, result: sim.zone ? [{ id: "zone1" }] : [] });
      }
      if (p === "/api/health") return sim.healthOk ? json(200, { ok: true, mode: sim.mode }) : json(503, { error: "down" });
      return json(404, {});
    },
  };

  const prompt = {
    async ask(q) { if (!sim.prompts.length) throw new Error("unexpected prompt: " + q); return sim.prompts.shift(); },
    async confirm(q) { if (!sim.prompts.length) throw new Error("unexpected confirm: " + q); return sim.prompts.shift(); },
    async choose(q) { if (!sim.prompts.length) throw new Error("unexpected choose: " + q); return sim.prompts.shift(); },
  };
  const clock = { now: () => new Date("2026-12-17T10:00:00Z"), sleep: async () => {} };
  sim.adapters = { fs, runner, http, prompt, clock };
  return sim;
}

export async function run(argv, { env = BASE_ENV, sim = makeSim(), tty = false, adapters, defaultMode = false } = {}) {
  // The CLI defaults to live; most simulations were written for the sandbox, so they ask for it unless a test checks the default.
  if (!defaultMode && argv[0] === "setup" && !argv.includes("--mode")) argv = [...argv, "--mode", "test"];
  const out = [], err = [];
  const code = await main(argv, {
    env, adapters: adapters ?? sim.adapters, io: { out: (s) => out.push(s), err: (s) => err.push(s) }, isTTY: tty, pkgRoot: PKG_ROOT, nodeVersion: "24.0.0",
  });
  return { code, out: out.join("\n"), err: err.join("\n"), all: out.join("\n") + "\n" + err.join("\n"), sim };
}

export const idx = (sim, pred) => sim.events.findIndex(pred);
export const runIdx = (sim, text, from = 0) => sim.events.findIndex((e, n) => n >= from && e.k === "run" && e.j.includes(text));
export const httpIdx = (sim, m, urlPart, from = 0) => sim.events.findIndex((e, n) => n >= from && e.k === "http" && e.m === m && e.url.includes(urlPart));
