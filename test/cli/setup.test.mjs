import test from "node:test";
import assert from "node:assert/strict";
import { makeSim, run, BASE_ENV, KEYS, WEBHOOK_SECRET, STATE_DIR, ORIGINAL_LAYOUT, runIdx, httpIdx } from "./helpers.mjs";

const SECRETS = [KEYS.whop, KEYS.clientSecret, KEYS.cf, WEBHOOK_SECRET, "shpat_sim_access_token_1"];
const noSecret = (text) => { for (const s of SECRETS) assert.ok(!text.includes(s), "leaked a secret in output"); };

test("full setup: order of calls and content of the bodies", async () => {
  const r = await run(["setup", "--yes"]);
  assert.equal(r.code, 0, r.all);
  const s = r.sim;
  const order = [
    runIdx(s, "--version"), runIdx(s, "whoami --json"), httpIdx(s, "POST", "/admin/oauth/access_token"), httpIdx(s, "POST", "graphql.json"),
    runIdx(s, "kv namespace create"), runIdx(s, " deploy "), runIdx(s, "secret bulk"), runIdx(s, "versions list"), httpIdx(s, "GET", "/api/health"),
    httpIdx(s, "POST", "/webhooks"), runIdx(s, "secret bulk", runIdx(s, "secret bulk") + 1),
  ];
  assert.ok(order.every((n) => n >= 0), "every step happened: " + order);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "steps ran in order");
  const themeUpsert = s.http.findIndex((h) => h.json?.query?.includes("themeFilesUpsert"));
  assert.ok(themeUpsert > s.http.findIndex((h) => h.url.endsWith("/webhooks")), "theme is written after the webhook exists");

  // token request: form encoded client credentials, no scope
  const tok = s.http.find((h) => h.url.endsWith("/admin/oauth/access_token"));
  assert.deepEqual(tok.form, { grant_type: "client_credentials", client_id: KEYS.clientId, client_secret: KEYS.clientSecret });
  // graphql goes with the token in the header
  assert.equal(s.http.find((h) => h.url.includes("graphql")).headers["x-shopify-access-token"], "shpat_sim_access_token_1");

  // webhook body
  const hook = s.http.find((h) => h.method === "POST" && h.url.endsWith("/webhooks"));
  assert.ok(hook.url.startsWith("https://sandbox-api.whop.com/api/v1"), "test mode uses the sandbox");
  assert.deepEqual(hook.json.events, ["payment.succeeded", "refund.created", "refund.updated"]);
  assert.equal(hook.json.url, "https://sim-worker.example-sub.workers.dev/webhooks/whop");
  assert.match(hook.json.api_version_date, /^\d{4}-\d{2}-\d{2}/);
  assert.equal(hook.headers["Api-Version-Date"], hook.json.api_version_date);
  assert.equal(hook.headers.authorization, "Bearer " + KEYS.whop);

  // secrets: sent through stdin, never as arguments
  assert.deepEqual(Object.keys(s.secretsSet).sort(), ["SHOPIFY_API_KEY", "SHOPIFY_API_SECRET", "WHOP_API_KEY", "WHOP_WEBHOOK_SECRET"]);
  assert.equal(s.secretsSet.WHOP_WEBHOOK_SECRET, WEBHOOK_SECRET);
  for (const run1 of s.runs) for (const a of run1.args) for (const sec of SECRETS) assert.ok(!a.includes(sec), "secret in an argument");

  // wrangler.toml rendered from the template
  const toml = [...s.files.entries()].find(([k]) => k.endsWith("/wrangler.toml"));
  assert.equal(toml, undefined, "temp dir is cleaned up");
  const cfgWrite = s.events.find((e) => e.k === "write" && e.p.endsWith("/wrangler.toml"));
  assert.ok(cfgWrite);

  // theme: snippet filled, render line added, original backed up
  const up = s.http.filter((h) => h.json?.query?.includes("themeFilesUpsert")).pop().json.variables;
  assert.equal(up.themeId, "gid://shopify/OnlineStoreTheme/2002", "unpublished theme, never the live one");
  const names = up.files.map((f) => f.filename).sort();
  assert.deepEqual(names, ["layout/theme.liquid", "snippets/sidecart-checkout.liquid"]);
  const snippet = up.files.find((f) => f.filename.startsWith("snippets/")).body.value;
  assert.ok(snippet.includes("assign sidecart_pay_url = 'https://sim-worker.example-sub.workers.dev/'"));
  assert.ok(!snippet.includes("{{PAY_URL}}"));
  const layout = up.files.find((f) => f.filename === "layout/theme.liquid").body.value;
  assert.ok(layout.includes("{% render 'sidecart-checkout' %}\r\n</body>"), "line added before </body> with the file's own line endings");
  const bk = [...s.files.entries()].find(([k]) => k.includes(".backup/2002/layout__theme.liquid"));
  assert.equal(bk[1], ORIGINAL_LAYOUT, "backup holds the exact original");
  // state has no secret
  const state = s.files.get(`${STATE_DIR}/my-shop.json`);
  noSecret(state);
  const parsed = JSON.parse(state);
  assert.equal(parsed.webhookId, "hook_SIM1");
  assert.equal(parsed.kvId, "abcdef0123456789abcdef0123456789");
  assert.deepEqual(parsed.versions.slice(0, 2), ["v3-new", "v2-prev"]);
  noSecret(r.all);
  assert.match(r.out, /4242 4242 4242 4242/);
});

test("the wrangler config carries the right values and no leftover token", async () => {
  const r = await run(["setup", "--yes", "--markets", "US:USD,GB:GBP", "--shipping", "4.5", "--products", "11,22"]);
  assert.equal(r.code, 0, r.all);
  const sim = makeSim();
  const orig = sim.adapters.fs.writeFile;
  let seen;
  sim.adapters.fs.writeFile = async (p, t) => { if (p.endsWith("/wrangler.toml")) seen = t; return orig(p, t); };
  await run(["setup", "--yes", "--markets", "US:USD,GB:GBP", "--shipping", "4.5", "--products", "11,22"], { sim });
  assert.match(seen, /^name = "sidecart-my-shop"/m);
  assert.match(seen, /^MODE = "test"/m);
  assert.match(seen, /^MARKET_CURRENCIES = "US:USD,GB:GBP"/m);
  assert.match(seen, /^SHIPPING_CENTS = "450"/m);
  assert.match(seen, /^SHOPIFY_PRODUCT_ID = "11,22"/m);
  assert.match(seen, /^DEFAULT_CURRENCY = "EUR"/m);
  assert.match(seen, /^id = "abcdef0123456789abcdef0123456789"/m);
  assert.match(seen, /^SHOP_ORIGINS = "https:\/\/shop\.example\.com,https:\/\/my-shop\.myshopify\.com"/m);
  assert.deepEqual(seen.match(/\{\{[A-Z_]+\}\}/g)?.filter((t) => t !== "{{TOKEN}}") ?? [], []);
  for (const k of SECRETS) assert.ok(!seen.includes(k));
});

test("rerun is idempotent: same layout, backup of the original kept, webhook reused", async () => {
  const sim = makeSim();
  await run(["setup", "--yes"], { sim });
  const layoutAfterFirst = sim.themeFiles.get("layout/theme.liquid");
  const hooksBefore = sim.http.filter((h) => h.method === "POST" && h.url.endsWith("/webhooks")).length;
  const r2 = await run(["setup", "--yes"], { sim });
  assert.equal(r2.code, 0, r2.all);
  assert.equal(sim.themeFiles.get("layout/theme.liquid"), layoutAfterFirst);
  assert.equal(layoutAfterFirst.split("sidecart-checkout").length - 1, 1, "one render line only");
  assert.equal(sim.http.filter((h) => h.method === "POST" && h.url.endsWith("/webhooks")).length, hooksBefore, "no second webhook");
  const bk = [...sim.files.entries()].find(([k]) => k.includes(".backup/2002/layout__theme.liquid"));
  assert.equal(bk[1], ORIGINAL_LAYOUT);
  const kvCreates = sim.runs.filter((x) => x.args.join(" ").includes("kv namespace create")).length;
  assert.equal(kvCreates, 1, "KV namespace reused");
});

test("theme ACCESS_DENIED: no failure, three manual steps, snippet written to a file", async () => {
  const r = await run(["setup", "--yes"], { sim: makeSim({ accessDenied: true }) });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /ACCESS_DENIED/);
  assert.match(r.out, /\[HUMAN\] Shopify admin > Online Store > Themes/);
  assert.match(r.out, /\[HUMAN\] Add a snippet named sidecart-checkout/);
  assert.match(r.out, /\[HUMAN\] In layout\/theme.liquid add \{% render 'sidecart-checkout' %\}/);
  const manual = [...r.sim.files.entries()].find(([k]) => k.includes(".manual/") && k.endsWith("sidecart-checkout.liquid"));
  assert.ok(manual, "snippet content written to the manual folder");
  assert.ok(manual[1].includes("https://sim-worker.example-sub.workers.dev/"));
  assert.equal(r.sim.themeFiles.get("layout/theme.liquid"), ORIGINAL_LAYOUT, "theme untouched");
});

test("shop_not_permitted: explains the same-organization rule and stops before any cloud change", async () => {
  const r = await run(["setup", "--yes"], { sim: makeSim({ tokenError: "shop_not_permitted" }) });
  assert.equal(r.code, 1);
  assert.match(r.err, /shop_not_permitted/);
  assert.match(r.err, /same Shopify organization/);
  assert.match(r.err, /Dev Dashboard/);
  assert.equal(r.sim.runs.some((x) => x.args.join(" ").includes("deploy")), false, "nothing deployed");
  noSecret(r.all);
});

test("webhook 409: manual steps with the URL and no webhook secret pushed", async () => {
  const r = await run(["setup", "--yes"], { sim: makeSim({ webhookStatus: 409 }) });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /Could not create the webhook/);
  assert.match(r.out, /https:\/\/sim-worker\.example-sub\.workers\.dev\/webhooks\/whop/);
  assert.match(r.out, /payment\.succeeded, refund\.created, refund\.updated/);
  assert.match(r.out, /\[HUMAN\]/);
  assert.equal(r.sim.secretsSet.WHOP_WEBHOOK_SECRET, undefined);
  const st = JSON.parse(r.sim.files.get(`${STATE_DIR}/my-shop.json`));
  assert.equal(st.webhookId, undefined);
  assert.equal(st.webhookManual, true);
});

test("themes: never the live theme by default; --theme main needs --yes; an id of the live theme is refused", async () => {
  const onlyLive = makeSim({ themes: [{ id: "gid://shopify/OnlineStoreTheme/2001", name: "Live theme", role: "MAIN" }] });
  const a = await run(["setup", "--yes"], { sim: onlyLive });
  assert.equal(a.code, 0, a.all);
  const liveId = "gid://shopify/OnlineStoreTheme/2001";
  assert.equal(onlyLive.duplicates.length, 1, "no unpublished theme: the live theme is copied");
  assert.equal(onlyLive.duplicates[0].id, liveId);
  const writes = onlyLive.http.filter((h) => h.json?.query?.includes("themeFilesUpsert"));
  assert.ok(writes.length > 0 && writes.every((h) => h.json.variables.themeId !== liveId), "files go to the copy, never to the live theme");
  assert.match(a.out, /Duplicated the live theme as the unpublished/);
  const refused = makeSim({ themes: [{ id: liveId, name: "Live theme", role: "MAIN" }], prompts: [false] });
  const a2 = await run(["setup"], { sim: refused, tty: true });
  assert.equal(refused.duplicates.length, 0, "a no to the copy duplicates nothing");
  assert.match(a2.out, /Duplicate/);
  const b = await run(["setup", "--yes", "--theme", "2001"], { sim: makeSim() });
  assert.equal(b.code, 1);
  assert.match(b.err, /live theme/);
  const sim = makeSim();
  const c = await run(["setup", "--yes", "--theme", "main"], { sim });
  assert.equal(c.code, 0, c.all);
  assert.equal(sim.http.filter((h) => h.json?.query?.includes("themeFilesUpsert")).pop().json.variables.themeId, "gid://shopify/OnlineStoreTheme/2001");
});

test("missing variables in non-interactive mode: clear list, nothing executed", async () => {
  const r = await run(["setup", "--yes"], { env: { PKG_STATE_DIR: STATE_DIR } });
  assert.equal(r.code, 1);
  for (const n of ["WHOP_API_KEY", "SHOPIFY_STORE", "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET"]) assert.match(r.err, new RegExp(n));
  assert.equal(r.sim.runs.length, 0);
  assert.equal(r.sim.http.length, 0);
  const live = await run(["setup", "--yes", "--mode", "live"]);
  assert.equal(live.code, 1);
  assert.match(live.err, /SHIPPING/);
});

test("non-interactive without --yes (no TTY) refuses live mode; with --yes it uses the live API", async () => {
  const r = await run(["setup", "--mode", "live", "--shipping", "0"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--yes/);
  const sim = makeSim({ mode: "live" });
  const ok = await run(["setup", "--mode", "live", "--shipping", "0", "--yes"], { sim });
  assert.equal(ok.code, 0, ok.all);
  const hook = sim.http.find((h) => h.method === "POST" && h.url.endsWith("/webhooks"));
  assert.ok(hook.url.startsWith("https://api.whop.com/api/v1"));
});

test("shop currency mismatch is refused", async () => {
  const r = await run(["setup", "--yes", "--currency", "USD"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /shop currency EUR/);
});

test("pay domain: Cloudflare zone -> custom domain route in the config; no zone -> Pages relay and CNAME help", async () => {
  const withZone = makeSim({ zone: true });
  let cfg;
  const orig = withZone.adapters.fs.writeFile;
  withZone.adapters.fs.writeFile = async (p, t) => { if (p.endsWith("/wrangler.toml")) cfg = t; return orig(p, t); };
  const z = await run(["setup", "--yes", "--pay-domain", "pay.example.com"], { sim: withZone });
  assert.equal(z.code, 0, z.all);
  assert.match(cfg, /^routes = \[\{ pattern = "pay\.example\.com", custom_domain = true \}\]$/m);
  assert.ok(cfg.indexOf("routes =") < cfg.indexOf("[vars]"), "top-level key placed before the first table");
  assert.equal(withZone.runs.some((x) => x.args.join(" ").includes("pages")), false);

  const noZone = makeSim({ zone: false });
  const n = await run(["setup", "--yes", "--pay-domain", "pay.example.com"], { sim: noZone });
  assert.equal(n.code, 0, n.all);
  assert.ok(noZone.runs.some((x) => x.args.join(" ").includes("pages project create sim-relay") || x.args.join(" ").includes("pages project create sidecart-my-shop-relay")));
  assert.ok(noZone.runs.some((x) => x.args.join(" ").includes("pages deploy")));
  assert.match(n.out, /CNAME\s+pay\s+->\s+sidecart-my-shop-relay\.pages\.dev/);
  assert.match(n.out, /\[HUMAN\]/);
});

test("Apple Pay: only in live mode; 409 -> GET -> PATCH; polls until ready", async () => {
  const test1 = makeSim();
  const t = await run(["setup", "--yes", "--apple-pay", "pay.example.com"], { sim: test1 });
  assert.match(t.out, /not available in the Whop sandbox/);
  assert.equal(test1.http.some((h) => h.method !== "GET" && h.url.includes("/domains")), false);

  const live = makeSim({ domainExists: true, mode: "live" });
  const r = await run(["setup", "--yes", "--mode", "live", "--shipping", "0", "--apple-pay", "pay.example.com"], { sim: live });
  assert.equal(r.code, 0, r.all);
  const calls = live.http.filter((h) => h.url.includes("/domains")).map((h) => h.method);
  assert.deepEqual(calls.slice(0, 5), ["GET", "POST", "GET", "PATCH", "POST"]); // first GET: the key-rights probe
  assert.ok(live.http.some((h) => h.method === "POST" && /\/domains\/dom_SIM\/check$/.test(h.url)), "the domain is re-checked: that is what moves it to ready");
  assert.deepEqual(live.http.find((h) => h.method === "POST" && h.url.endsWith("/domains")).json, { account_id: "biz_XXXX", domain: "pay.example.com", apple_pay: {} });
  assert.match(r.out, /Apple Pay is ready/);
});

test("meta pixel: both snippets and both render lines; token only goes to secrets", async () => {
  const sim = makeSim({ themeFiles: { "layout/theme.liquid": "<html>\n<head>\n  {{ content_for_header }}\n</head>\n<body>\n</body>\n</html>\n" } });
  const r = await run(["setup", "--yes", "--meta-pixel", "1234567890", "--meta-token", "EAAB_sim_meta_token"], { sim });
  assert.equal(r.code, 0, r.all);
  assert.equal(sim.secretsSet.META_CAPI_TOKEN, "EAAB_sim_meta_token");
  assert.ok(!r.all.includes("EAAB_sim_meta_token"));
  const layout = sim.themeFiles.get("layout/theme.liquid");
  assert.ok(layout.indexOf("sidecart-meta-pixel") > layout.indexOf("content_for_header") && layout.indexOf("sidecart-meta-pixel") < layout.indexOf("</head>"));
  assert.ok(sim.themeFiles.get("snippets/sidecart-meta-pixel.liquid").includes("'1234567890'"));
});

const { WHOP_COMPANY_ID, WHOP_PRODUCT_ID, ...ENV_NO_WHOP_IDS } = BASE_ENV;

test("Whop discovery follows the OpenAPI: GET /accounts/me, then GET /products?account_id (never company_id)", async () => {
  const sim = makeSim({ productList: [{ id: "prod_ONE", title: "Checkout", collect_shipping_address: true }] });
  const r = await run(["setup", "--yes"], { env: ENV_NO_WHOP_IDS, sim });
  assert.equal(r.code, 0, r.all);
  assert.ok(sim.http.some((h) => h.method === "GET" && h.url === "https://sandbox-api.whop.com/api/v1/accounts/me"));
  assert.ok(sim.http.every((h) => !h.url.includes("/companies") && !h.url.includes("company_id")));
  assert.match(sim.productListUrl, /\/products\?first=50&account_id=biz_SIMLIST$/);
  assert.equal(sim.productCreates.length, 0, "an existing product is reused, nothing is created");
  assert.match(r.all, /company biz_SIMLIST, product prod_ONE/);
});

test("no product: --yes creates the hidden product (visibility hidden, address collected) with an Idempotency-Key", async () => {
  const sim = makeSim({ productList: [] });
  const r = await run(["setup", "--yes"], { env: ENV_NO_WHOP_IDS, sim });
  assert.equal(r.code, 0, r.all);
  assert.equal(sim.productCreates.length, 1);
  const { body, headers } = sim.productCreates[0];
  assert.deepEqual(body, { account_id: "biz_SIMLIST", title: "Store checkout", visibility: "hidden", collect_shipping_address: true, send_welcome_message: false, global_affiliate_status: "disabled", member_affiliate_status: "disabled" });
  assert.match(headers["Idempotency-Key"], /^sidecart-product-\d+$/);
  assert.equal(headers.authorization, "Bearer " + KEYS.whop);
  assert.match(r.all, /Created the hidden Whop product prod_SIMNEW/);
});

test("no product, interactive: the creation waits for a yes; a no leads to the manual steps", async () => {
  const yes = makeSim({ productList: [], prompts: [true] });
  await run(["setup"], { env: ENV_NO_WHOP_IDS, sim: yes, tty: true });
  assert.equal(yes.productCreates.length, 1, "confirmed: one POST /products");
  const no = makeSim({ productList: [], prompts: [false, ""] });
  const r = await run(["setup"], { env: ENV_NO_WHOP_IDS, sim: no, tty: true });
  assert.equal(no.productCreates.length, 0, "refused: no POST /products");
  assert.equal(r.code, 1);
  assert.match(r.all, /\[HUMAN\].*hidden product/);
});

test("product creation refused by the API: warning, manual steps, clear error and no crash", async () => {
  const sim = makeSim({ productList: [], productCreateStatus: 403 });
  const r = await run(["setup", "--yes"], { env: ENV_NO_WHOP_IDS, sim });
  assert.equal(r.code, 1);
  assert.match(r.all, /Could not create the product through the API \(HTTP 403/);
  assert.match(r.all, /\[HUMAN\]/);
  assert.match(r.err, /Whop product id missing/);
});

test("an existing product without address collection gets a warning", async () => {
  const sim = makeSim({ productList: [{ id: "prod_NOADDR", title: "Old", collect_shipping_address: false }] });
  const r = await run(["setup", "--yes"], { env: ENV_NO_WHOP_IDS, sim });
  assert.equal(r.code, 0, r.all);
  assert.match(r.all, /\[HUMAN\] Product prod_NOADDR does not collect a shipping address/);
});

test("reference install: webhook carries resource_id, relay is created with --force and its domain is attached by API", async () => {
  const sim = makeSim({ zone: false });
  const r = await run(["setup", "--yes", "--pay-domain", "pay.example.com"], { sim });
  assert.equal(r.code, 0, r.all);
  const hook = sim.http.find((h) => h.method === "POST" && h.url.endsWith("/webhooks"));
  assert.equal(hook.json.resource_id, "biz_XXXX");
  assert.deepEqual(hook.json.events, ["payment.succeeded", "refund.created", "refund.updated"]);
  const create = sim.runs.find((x) => x.args.join(" ").includes("pages project create"));
  assert.ok(create.args.includes("--force"), "recent wrangler delegates project create to Workers unless --force");
  assert.equal(sim.cloudflareCalls.length, 1);
  assert.match(sim.cloudflareCalls[0].url, /\/accounts\/acc_sim_1\/pages\/projects\/sidecart-my-shop-relay\/domains$/);
  assert.deepEqual(sim.cloudflareCalls[0].json, { name: "pay.example.com" });
  assert.match(r.out, /account Sim Account/);
  assert.match(r.out, /CNAME\s+pay\s+->/);
});

test("Apple Pay on the shop's own domain: warned (Shopify serves its own Apple file there)", async () => {
  const live = makeSim({ mode: "live" });
  const r = await run(["setup", "--yes", "--mode", "live", "--shipping", "0", "--apple-pay", "shop.example.com"], { sim: live });
  assert.match(r.all, /shop's own domain/);
});

test("a missing Whop key right is named, with the rights the key needs", async () => {
  const { scopeHint, WHOP_KEY_RIGHTS } = await import("../../cli/src/whop.js");
  const h = scopeHint({ json: { error: { message: "Company API key is not authorized for the domain:read scope." } } });
  assert.match(h, /domain:read/);
  assert.match(h, /6-digit code/);
  for (const right of WHOP_KEY_RIGHTS) assert.ok(h.includes(right));
  assert.equal(scopeHint({ json: { error: { message: "nope" } } }), "");
});

test("default mode is live: needs --shipping and --yes, talks to the live Whop API, ends with the real checklist", async () => {
  const noShip = await run(["setup", "--yes"], { defaultMode: true });
  assert.equal(noShip.code, 1);
  assert.match(noShip.err, /SHIPPING/);
  const sim = makeSim({ mode: "live" });
  const r = await run(["setup", "--yes", "--shipping", "0"], { sim, defaultMode: true });
  assert.equal(r.code, 0, r.all);
  assert.ok(sim.http.some((h) => h.url.startsWith("https://api.whop.com/")));
  assert.equal(sim.http.some((h) => h.url.includes("sandbox-api.whop.com")), false);
  assert.match(r.out, /sidecart test-buy`: it prints the preview link/);
  assert.match(r.out, /test-buy --refund/);
  assert.match(r.out, /Email field BEFORE tapping the Apple Pay button/);
  const t = await run(["setup", "--yes", "--mode", "test"]);
  assert.match(t.all, /not verified in real use/);
});

test("one Whop key with every right: the list and the link are shown, read rights are probed, a missing one stops setup before any deploy", async () => {
  const ok = await run(["setup", "--yes"]);
  assert.match(ok.out, /Whop API key rights/);
  assert.match(ok.out, /Domain: read, manage/);
  assert.match(ok.out, /whop\.com\/dashboard\/biz_XXXX\/developer\//);
  assert.match(ok.out, /read rights are in place/);
  const sim = makeSim({ deniedScope: { path: "payments", scope: "payment:basic:read" } });
  const r = await run(["setup", "--yes"], { sim });
  assert.equal(r.code, 1);
  assert.match(r.all, /ONE key with all of them/);
  assert.match(r.all, /payment:basic:read/);
  assert.equal(sim.runs.some((x) => x.args.join(" ").includes("deploy")), false, "nothing deployed with a key that lacks rights");
});

test("test-buy: arms a 15-minute token in KV (hash only) and prints the preview link; --refund refunds the last test payment and checks Shopify", async () => {
  const { tokenHash } = await import("../../cli/src/testbuy.js");
  const sim = makeSim({ mode: "live", payments: [
    { id: "pay_old", status: "paid", created_at: "2026-12-17T09:00:00Z", metadata: { cko_test: "1" } },
    { id: "pay_real", status: "paid", created_at: "2026-12-17T09:30:00Z", metadata: { cko_sid: "x" } },
    { id: "pay_new", status: "paid", created_at: "2026-12-17T09:40:00Z", metadata: { cko_test: "1" } },
  ] });
  const s = await run(["setup", "--yes", "--shipping", "0"], { sim, defaultMode: true });
  assert.equal(s.code, 0, s.all);
  const t = await run(["test-buy"], { sim });
  assert.equal(t.code, 0, t.all);
  const put = sim.runs.find((x) => x.args.join(" ").includes("kv key put"));
  assert.ok(put.args.includes("--ttl") && put.args[put.args.indexOf("--ttl") + 1] === "900");
  assert.ok(put.args.includes("--namespace-id"));
  const link = /(https:\/\/\S+)/.exec(t.out.split("\n").find((l) => l.includes("sidecart_tb=")))[1];
  const token = new URL(link).searchParams.get("sidecart_tb");
  assert.match(token, /^[a-f0-9]{48}$/);
  assert.ok(put.args.includes("testbuy:" + tokenHash(token)), "KV holds the hash, never the token");
  assert.ok(!JSON.stringify(put.args).includes(token));
  assert.match(link, /preview_theme_id=2002/);
  const r = await run(["test-buy", "--refund"], { sim });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(sim.refunds.map((x) => x.id), ["pay_new"], "the newest test payment only, never a real sale");
  assert.match(r.out, /Shopify recorded the refund/);
  const lag = makeSim({ payments: [{ id: "pay_new", status: "paid", metadata: { cko_test: "1" } }], shopifyRefund: false });
  await run(["setup", "--yes"], { sim: lag });
  const l = await run(["test-buy", "--refund"], { sim: lag });
  assert.equal(l.code, 1);
  assert.match(l.all, /does not show it yet/);
  const none = makeSim({ payments: [{ id: "pay_real", status: "paid", metadata: {} }] });
  await run(["setup", "--yes"], { sim: none });
  const n = await run(["test-buy", "--refund"], { sim: none });
  assert.equal(n.code, 1);
  assert.equal(none.refunds.length, 0);
});
