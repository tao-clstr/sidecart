import test from "node:test";
import assert from "node:assert/strict";
import { run, makeSim, BASE_ENV, KEYS, PKG_ROOT } from "./helpers.mjs";
import fsp from "node:fs/promises";

// Adapters that blow up when used: --dry-run must wrap them, never call them. Reads of existing files are the only thing allowed through.
function boom(name) { return () => { throw new Error("dry-run used a real " + name); }; }
function explosive() {
  const sim = makeSim();
  return {
    runner: { run: boom("process") },
    http: { request: boom("network call") },
    fs: {
      readFile: async (p) => { try { return await fsp.readFile(p, "utf8"); } catch { return null; } },
      readdir: async () => [], writeFile: boom("file write"), mkdirp: boom("mkdir"), copyDir: boom("copy"), rm: boom("rm"), tmpdir: boom("tmpdir"),
    },
    prompt: sim.adapters.prompt, clock: sim.adapters.clock,
  };
}

const ENV = { ...BASE_ENV, PKG_STATE_DIR: "/nonexistent/state" };

test("--dry-run: no network, no process, no write; every expected call is printed", async () => {
  const r = await run(["setup", "--dry-run", "--yes"], { env: ENV, adapters: explosive() });
  assert.equal(r.code, 0, r.all);
  for (const needle of [
    "$ npx --yes wrangler@4 whoami --json",
    "POST https://my-shop.myshopify.com/admin/oauth/access_token",
    "$ npx --yes wrangler@4 kv namespace create sidecart-my-shop-PLANS",
    "$ npx --yes wrangler@4 deploy --name sidecart-my-shop",
    "$ npx --yes wrangler@4 secret bulk --name sidecart-my-shop",
    "$ npx --yes wrangler@4 versions list --name sidecart-my-shop --json",
    "GET https://sidecart-my-shop.example-subdomain.workers.dev/api/health",
    "POST https://sandbox-api.whop.com/api/v1/webhooks",
    "themeFilesUpsert",
    "write ",
  ]) assert.ok(r.out.includes(needle), "missing in dry-run output: " + needle);
  assert.match(r.out, /"events":\["payment\.succeeded","refund\.created","refund\.updated"\]/);
  assert.match(r.out, /DRY RUN/);
});

test("--dry-run: the secrets never appear in the output", async () => {
  const r = await run(["setup", "--dry-run", "--yes", "--meta-pixel", "1234567890", "--meta-token", "EAAB_meta_secret_value"], { env: ENV, adapters: explosive() });
  assert.equal(r.code, 0, r.all);
  for (const s of [KEYS.whop, KEYS.clientSecret, KEYS.cf, "shpat_dryrun0000000000", "ws_dryrun_", "EAAB_meta_secret_value", "dry-run-cloudflare-token"]) {
    assert.ok(!r.all.includes(s), "secret visible: " + s);
  }
  assert.match(r.out, /"WHOP_API_KEY":"\*\*\*"/);
  assert.match(r.out, /"client_secret":"\*\*\*"/);
  assert.match(r.out, /"authorization":"\*\*\*"/);
});

test("--dry-run with every option: relay, Apple Pay (live), pay domain", async () => {
  const r = await run(["setup", "--dry-run", "--yes", "--mode", "live", "--shipping", "0", "--pay-domain", "pay.example.com", "--apple-pay", "pay.example.com"], { env: ENV, adapters: explosive() });
  assert.equal(r.code, 0, r.all);
  assert.ok(r.out.includes("POST https://api.whop.com/api/v1/domains"));
  assert.ok(r.out.includes("pages project create"));
  assert.ok(r.out.includes("pages deploy"));
});

test("--dry-run for status, rollback and uninstall prints and executes nothing", async () => {
  const sim = makeSim();
  await run(["setup", "--yes"], { sim });
  const stateFile = [...sim.files.keys()].find((k) => k.endsWith("my-shop.json"));
  const real = sim.adapters;
  const guarded = { ...real, runner: { run: boom("process") }, http: { request: boom("network call") }, fs: { ...real.fs, writeFile: boom("file write"), rm: boom("rm") } };
  for (const argv of [["rollback", "--dry-run"], ["uninstall", "--dry-run", "--yes"]]) {
    const r = await run(argv, { adapters: guarded, sim });
    assert.equal(r.code, 0, argv.join(" ") + "\n" + r.all);
    assert.ok(r.out.includes("[dry-run]"));
  }
  assert.ok(sim.files.has(stateFile), "state kept");
});
