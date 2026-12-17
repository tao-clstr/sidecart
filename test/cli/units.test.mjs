import test from "node:test";
import assert from "node:assert/strict";
import { parseKvId, parseKvListId, parseWorkersDevUrl, parseVersionIds, renderTemplate, addCustomDomainRoute } from "../../cli/src/wrangler.js";
import { insertRender, removeRender, hasRender, CHECKOUT_LINE } from "../../cli/src/theme.js";
import { parseArgs, UsageError } from "../../cli/src/args.js";
import { makeRedactor } from "../../cli/src/redact.js";
import { makeSim, run, PKG_ROOT } from "./helpers.mjs";
import fsp from "node:fs/promises";
import path from "node:path";

const ID = "0123456789abcdef0123456789abcdef";

test("kv namespace create output: toml, jsonc and plain json", () => {
  assert.equal(parseKvId(`✨ Success!\nAdd the following to your configuration file in your kv_namespaces array:\n[[kv_namespaces]]\nbinding = "PLANS"\nid = "${ID}"\n`), ID);
  assert.equal(parseKvId(`"kv_namespaces": [\n  {\n    "binding": "PLANS",\n    "id": "${ID}"\n  }\n]`), ID);
  assert.equal(parseKvId(JSON.stringify({ binding: "PLANS", id: ID })), ID);
  assert.equal(parseKvId(JSON.stringify([{ binding: "PLANS", id: ID }])), ID);
  assert.equal(parseKvId(`account_id = "ffffffffffffffffffffffffffffffff"\nid = '${ID}'`), ID, "account_id is not the namespace id");
  assert.equal(parseKvId("something went wrong"), null);
  assert.equal(parseKvListId(JSON.stringify([{ id: ID, title: "w-PLANS" }]), "w-PLANS"), ID);
});

test("deploy and versions parsing", () => {
  assert.equal(parseWorkersDevUrl("Deployed x\n  https://my-w.acct-sub.workers.dev\nCurrent Version ID: abc"), "https://my-w.acct-sub.workers.dev");
  const out = JSON.stringify([{ id: "old", number: 1, metadata: { created_on: "2026-12-01T00:00:00Z" } }, { id: "new", number: 2, metadata: { created_on: "2026-12-02T00:00:00Z" } }]);
  assert.deepEqual(parseVersionIds(out), ["new", "old"]);
  assert.deepEqual(parseVersionIds("not json"), []);
});

test("render line insertion is idempotent and removal is exact", () => {
  const src = "<html>\n<body>\n  <main></main>\n</body>\n</html>\n";
  const once = insertRender(src);
  assert.equal(once.changed, true);
  assert.ok(once.text.includes(CHECKOUT_LINE + "\n</body>"));
  const twice = insertRender(once.text);
  assert.equal(twice.changed, false);
  assert.equal(twice.text, once.text);
  assert.equal(removeRender(once.text), src);
  assert.ok(hasRender(once.text) && !hasRender(src));
  assert.ok(hasRender("{%- render 'sidecart-checkout' -%}"), "whitespace-control variants count as present");
  assert.throws(() => insertRender("<html></html>"), /no <\/body>/);
  const upper = insertRender("<HTML><BODY>x</BODY></HTML>");
  assert.ok(upper.text.includes(CHECKOUT_LINE + "\n</BODY>"));
});

test("template rendering: every token filled, TOKEN comment left, quotes escaped, route before the first table", async () => {
  const tpl = await fsp.readFile(path.join(PKG_ROOT, "worker", "wrangler.template.toml"), "utf8");
  const vars = Object.fromEntries([...new Set(tpl.match(/\{\{[A-Z_0-9]+\}\}/g))].map((t) => t.slice(2, -2)).filter((k) => k !== "TOKEN").map((k) => [k, k === "BRAND_NAME" ? 'My "Shop"' : "v_" + k]));
  const out = renderTemplate(tpl, vars);
  assert.ok(out.includes('BRAND_NAME = "My \\"Shop\\""'));
  assert.deepEqual((out.match(/\{\{[A-Z_0-9]+\}\}/g) || []).filter((t) => t !== "{{TOKEN}}"), []);
  assert.throws(() => renderTemplate(tpl, {}), /has no value/);
  const withRoute = addCustomDomainRoute(out, "pay.example.com");
  assert.ok(withRoute.indexOf("routes =") < withRoute.indexOf("[vars]"));
  const relay = await fsp.readFile(path.join(PKG_ROOT, "relay", "wrangler.template.toml"), "utf8");
  const r = renderTemplate(relay, { RELAY_NAME: "r", WORKER_NAME: "w" });
  assert.match(r, /service = "w"/);
});

test("argument parsing", () => {
  const a = parseArgs(["setup", "--dry-run", "--yes", "--mode=live", "--theme", "main", "--pay-domain", "pay.example.com"]);
  assert.equal(a.command, "setup");
  assert.deepEqual(a.flags, { "dry-run": true, yes: true, mode: "live", theme: "main", "pay-domain": "pay.example.com" });
  assert.equal(parseArgs(["rollback", "--theme"]).flags.theme, true);
  assert.equal(parseArgs(["rollback", "--theme", "--yes"]).flags.yes, true);
  assert.equal(parseArgs(["rollback", "--version", "abc"]).flags.version, "abc");
  assert.throws(() => parseArgs(["setup", "--nope"]), UsageError);
  assert.throws(() => parseArgs(["setup", "--mode"]), UsageError);
});

test("redaction masks registered secrets, bearer tokens and sensitive keys", () => {
  const r = makeRedactor();
  r.add("topsecretvalue");
  assert.equal(r.text("x topsecretvalue y"), "x *** y");
  assert.equal(r.text("Authorization: Bearer abc.def"), "Authorization: Bearer ***");
  assert.equal(r.text("client_secret=abc123&x=1"), "client_secret=***&x=1");
  assert.deepEqual(r.deep({ client_id: "ok", client_secret: "z", nested: { webhook_secret: "q", list: [{ access_token: "t" }] } }), { client_id: "ok", client_secret: "***", nested: { webhook_secret: "***", list: [{ access_token: "***" }] } });
});

test("errors never print a secret", async () => {
  const sim = makeSim();
  const origRun = sim.adapters.runner.run;
  sim.adapters.runner.run = async (c, a, o) => (a.join(" ").includes("deploy") && !a.includes("pages") ? { code: 1, stdout: "", stderr: "failed with token whop_test_dummy_key_123" } : origRun(c, a, o));
  const r = await run(["setup", "--yes"], { sim });
  assert.equal(r.code, 1);
  assert.match(r.err, /wrangler deploy failed/);
  assert.ok(!r.all.includes("whop_test_dummy_key_123"));
});

test("help, version, unknown command", async () => {
  const h = await run(["help"]);
  assert.equal(h.code, 0);
  for (const w of ["setup", "status", "uninstall", "rollback", "--dry-run", "--yes", "WHOP_API_KEY", "[HUMAN]", "Not affiliated with Shopify or Whop."]) assert.ok(h.out.includes(w), w);
  const v = await run(["--version"]);
  assert.match(v.out, /^\d+\.\d+\.\d+/);
  const u = await run(["frobnicate"]);
  assert.equal(u.code, 2);
});

import { exponent } from "../../worker/src/config.js";
test("shipping minor units follow the currency exponent", () => {
  assert.equal(Math.round(5 * 10 ** exponent("JPY")), 5);
  assert.equal(Math.round(4.5 * 10 ** exponent("EUR")), 450);
  assert.equal(Math.round(1.25 * 10 ** exponent("KWD")), 1250);
});
