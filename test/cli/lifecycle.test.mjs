import test from "node:test";
import assert from "node:assert/strict";
import { makeSim, run, BASE_ENV, KEYS, STATE_DIR, ORIGINAL_LAYOUT, runIdx, httpIdx } from "./helpers.mjs";

async function installed(opts) {
  const sim = makeSim(opts);
  const r = await run(["setup", "--yes"], { sim });
  assert.equal(r.code, 0, r.all);
  return sim;
}

test("uninstall restores the exact saved bytes, deletes the snippet, then the cloud resources", async () => {
  const sim = await installed();
  assert.notEqual(sim.themeFiles.get("layout/theme.liquid"), ORIGINAL_LAYOUT);
  assert.ok(sim.themeFiles.has("snippets/sidecart-checkout.liquid"));
  sim.runs.length = 0; sim.events.length = 0;
  const r = await run(["uninstall", "--yes"], { sim });
  assert.equal(r.code, 0, r.all);
  assert.equal(sim.themeFiles.get("layout/theme.liquid"), ORIGINAL_LAYOUT, "byte for byte (CRLF, tab and accent kept)");
  assert.equal(sim.themeFiles.has("snippets/sidecart-checkout.liquid"), false);
  // order: theme before webhook before wrangler deletes
  const t = httpIdx(sim, "POST", "graphql.json");
  const w = httpIdx(sim, "DELETE", "/webhooks/hook_SIM1");
  const d = runIdx(sim, "delete --name sidecart-my-shop --force");
  const kv = runIdx(sim, "kv namespace delete --namespace-id abcdef0123456789abcdef0123456789 --skip-confirmation");
  assert.ok(t >= 0 && t < w && w < d && d < kv, `order ${t} ${w} ${d} ${kv}`);
  assert.equal(sim.files.has(`${STATE_DIR}/my-shop.json`), false, "state removed");
  assert.ok([...sim.files.keys()].some((k) => k.includes(".backup/")), "backups kept");
  assert.ok(!r.all.includes(KEYS.whop) && !r.all.includes(KEYS.clientSecret));
});

test("uninstall keeps the merchant's later edits: only the sidecart lines go when the layout changed", async () => {
  const sim = await installed();
  sim.themeFiles.set("layout/theme.liquid", sim.themeFiles.get("layout/theme.liquid").replace("<head>", "<head><!-- added later -->"));
  const r = await run(["uninstall", "--yes"], { sim });
  assert.equal(r.code, 0, r.all);
  assert.equal(sim.themeFiles.get("layout/theme.liquid"), ORIGINAL_LAYOUT.replace("<head>", "<head><!-- added later -->"));
  assert.match(r.all, /changed since setup/);
});

test("uninstall without --yes in a non-interactive shell refuses; with a theme it cannot restore it stops before deleting the Worker", async () => {
  const sim = await installed();
  const refused = await run(["uninstall"], { sim });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /--yes/);
  const noCreds = await run(["uninstall", "--yes"], { sim, env: { PKG_STATE_DIR: STATE_DIR, SHOPIFY_STORE: "my-shop.myshopify.com" } });
  assert.equal(noCreds.code, 1);
  assert.equal(sim.runs.some((x) => x.args.join(" ").startsWith("delete") || x.args.join(" ").includes(" delete ")), false, "Worker still there");
  assert.match(noCreds.all, /theme still sends buyers/);
});

test("uninstall when the theme API answers ACCESS_DENIED: manual steps, no cloud deletion without --force", async () => {
  const sim = await installed();
  sim.accessDenied = true;
  const r = await run(["uninstall", "--yes"], { sim });
  assert.equal(r.code, 1);
  assert.match(r.all, /\[HUMAN\] In Shopify admin > Edit code: remove/);
  assert.equal(sim.runs.some((x) => x.args.join(" ").includes("kv namespace delete")), false);
  const forced = await run(["uninstall", "--yes", "--force"], { sim });
  assert.ok(sim.runs.some((x) => x.args.join(" ").includes("kv namespace delete")));
  assert.equal(forced.code, 1, "still reports the theme left for the user");
});

test("rollback goes to the previous Worker version, then checks health", async () => {
  const sim = await installed();
  sim.runs.length = 0; sim.events.length = 0;
  const r = await run(["rollback"], { sim });
  assert.equal(r.code, 0, r.all);
  const rb = sim.runs.find((x) => x.args.includes("rollback"));
  assert.ok(rb.args.join(" ").includes("rollback v2-prev --name sidecart-my-shop"), rb.args.join(" "));
  assert.ok(runIdx(sim, "rollback") < httpIdx(sim, "GET", "/api/health"));
  assert.match(r.out, /rolling back to v2-prev/);
  const chosen = await run(["rollback", "--version", "v1-old"], { sim });
  assert.equal(chosen.code, 0, chosen.all);
  assert.ok(sim.runs.some((x) => x.args.join(" ").includes("rollback v1-old")));
});

test("rollback exits non-zero when health fails after the rollback", async () => {
  const sim = await installed();
  sim.healthOk = false;
  const r = await run(["rollback"], { sim });
  assert.equal(r.code, 1);
  assert.match(r.all, /Health check failed/);
});

test("rollback --theme restores the backup without touching the Worker", async () => {
  const sim = await installed();
  sim.runs.length = 0;
  const r = await run(["rollback", "--theme"], { sim });
  assert.equal(r.code, 0, r.all);
  assert.equal(sim.themeFiles.get("layout/theme.liquid"), ORIGINAL_LAYOUT);
  assert.equal(sim.runs.length, 0);
});

test("status: table and json", async () => {
  const sim = await installed();
  const t = await run(["status"], { sim });
  assert.equal(t.code, 0, t.all);
  assert.match(t.out, /worker health\s+ok/);
  assert.match(t.out, /whop webhook\s+ok/);
  assert.match(t.out, /theme\s+ok/);
  const j = await run(["status", "--json"], { sim });
  const o = JSON.parse(j.out);
  assert.equal(o.shop, "my-shop.myshopify.com");
  assert.equal(o.checks.find((c) => c.check === "theme").state, "ok");
  assert.equal(o.checks.find((c) => c.check === "worker health").state, "ok");
  // without keys the checks that need them are skipped, not failed
  const nokeys = await run(["status", "--json"], { sim, env: { PKG_STATE_DIR: STATE_DIR } });
  const o2 = JSON.parse(nokeys.out);
  assert.equal(o2.checks.find((c) => c.check === "whop webhook").state, "skipped");
  assert.equal(nokeys.code, 0);
  sim.healthOk = false;
  const bad = await run(["status"], { sim });
  assert.equal(bad.code, 1);
});

test("commands that need a setup say so when there is none", async () => {
  const r = await run(["status"], { sim: makeSim() });
  assert.equal(r.code, 1);
  assert.match(r.err, /Run "sidecart setup" first/);
});

test("interactive setup asks for what is missing and never echoes a secret", async () => {
  const sim = makeSim({ prompts: ["shpss_typed_secret_value", "whop_typed_key_value", "my-shop.myshopify.com", "client_typed_id"] });
  // order of questions: whop key, shop, client id, client secret
  sim.prompts = ["whop_typed_key_value", "my-shop.myshopify.com", "client_typed_id", "shpss_typed_secret_value"];
  const r = await run(["setup"], { sim, tty: true, env: { WHOP_COMPANY_ID: "biz_XXXX", WHOP_PRODUCT_ID: "prod_XXXX", CLOUDFLARE_API_TOKEN: KEYS.cf, PKG_STATE_DIR: STATE_DIR } });
  assert.equal(r.code, 0, r.all);
  assert.ok(!r.all.includes("whop_typed_key_value") && !r.all.includes("shpss_typed_secret_value"));
  assert.equal(sim.secretsSet.WHOP_API_KEY, "whop_typed_key_value");
});

test("Cloudflare login: interactive runs wrangler login, non-interactive explains CLOUDFLARE_API_TOKEN", async () => {
  const noTokenEnv = { ...BASE_ENV }; delete noTokenEnv.CLOUDFLARE_API_TOKEN;
  const a = await run(["setup", "--yes"], { sim: makeSim({ loggedIn: false }), env: noTokenEnv });
  assert.equal(a.code, 1);
  assert.match(a.err, /CLOUDFLARE_API_TOKEN/);
  const sim = makeSim({ loggedIn: false });
  const b = await run(["setup"], { sim, tty: true, env: noTokenEnv });
  assert.equal(b.code, 0, b.all);
  assert.match(b.out, /\[HUMAN\] A browser window opens/);
  assert.ok(sim.runs.some((x) => x.args.includes("login")));
});
