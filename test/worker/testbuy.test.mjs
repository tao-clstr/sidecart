// Test purchase: only a server-verified token lowers the charge; every other path charges the Shopify total.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { V, world, money, pay } from "../support/world.mjs";
import { kvKey } from "../../worker/src/testbuy.js";

console.error = () => {};
const TOKEN = "ab12".repeat(12);
const hash = (t) => createHash("sha256").update("sidecart-test-buy:" + t).digest("hex");
const arm = (w, token = TOKEN, exp = Date.now() + 900000) => w.kv.set(kvKey(hash(token)), JSON.stringify({ exp }));

test("full amount without a token: the session charges the Shopify total, whatever the browser sends", async () => {
  const w = world();
  arm(w);
  const s = await w.session([{ variant_id: V, quantity: 2 }], { test_buy: true, testBuy: true, total_cents: 100, price: "0.01" });
  assert.equal(s.status, 200);
  assert.equal(s.body.total_cents, 24800);
  assert.equal(s.meta.cko_test, undefined);
  assert.equal(w.variants.at(-1).initial_price, 248);
  assert.equal((await w.session([{ variant_id: V, quantity: 2 }], { tb: "" })).body.total_cents, 24800);
});

test("a token that is present but wrong, malformed or unknown is refused: never a silent full-price or discounted session", async () => {
  const w = world();
  arm(w);
  for (const tb of ["nope", "ab12".repeat(11), "ff".repeat(24), TOKEN.toUpperCase(), 7, { x: 1 }]) {
    const s = await w.session([{ variant_id: V, quantity: 1 }], { tb });
    assert.equal(s.status, 403, JSON.stringify(tb));
    assert.equal(s.body.error, "test_token");
  }
  assert.equal(w.configs.length, 0, "no Whop checkout was created");
});

test("valid token: the Whop minimum is charged, the order is tagged sidecart-test, stock moves, no Meta Purchase, the token is burnt", async () => {
  const w = world({ META_PIXEL_ID: "123456789", META_CAPI_TOKEN: "t" });
  arm(w);
  const s = await w.session([{ variant_id: V, quantity: 2 }], { tb: TOKEN, mk: "1" });
  assert.equal(s.status, 200);
  assert.equal(s.body.total_cents, 100);
  assert.equal(w.variants.at(-1).initial_price, 1);
  assert.equal(s.meta.cko_test, "1");
  const r = await w.hook("payment.succeeded", pay(s, { total: money("1.00") }));
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.equal(r.result, "created");
  const o = w.orders[0];
  assert.ok(o.tags.includes("sidecart-test"));
  assert.equal(o.transactions[0].amountSet.shopMoney.amount, "1.00");
  assert.equal(o.shippingLines[0].title, "Sidecart test charge");
  assert.deepEqual(o.lineItems.map((l) => l.quantity), [2], "the products are on the order, so the stock moves");
  assert.equal(w.capi.length, 0, "a test purchase is not a sale for Meta");
  assert.equal(w.kv.has(kvKey(hash(TOKEN))), false, "burnt: removed from KV");
});

test("a normal session pays the full amount and its order has no test tag", async () => {
  const w = world();
  arm(w);
  const s = await w.session([{ variant_id: V, quantity: 1 }]);
  const r = await w.hook("payment.succeeded", pay(s, { total: money("124.00") }));
  assert.equal(r.result, "created");
  assert.equal(w.orders[0].tags.includes("sidecart-test"), false);
});

test("a full-price payment cannot ride on a test session, nor a test amount on a normal one", async () => {
  const w = world();
  arm(w);
  const t = await w.session([{ variant_id: V, quantity: 1 }], { tb: TOKEN });
  assert.equal((await w.hook("payment.succeeded", pay(t, { id: "pay_x", total: money("124.00") }))).status, 422);
  const n = await w.session([{ variant_id: V, quantity: 1 }]);
  assert.equal((await w.hook("payment.succeeded", pay(n, { id: "pay_y", total: money("1.00") }))).status, 422);
  assert.equal(w.orders.length, 0);
});

test("expired token: refused, even while the KV key still exists", async () => {
  const w = world();
  arm(w, TOKEN, Date.now() - 1000);
  const s = await w.session([{ variant_id: V, quantity: 1 }], { tb: TOKEN });
  assert.equal(s.status, 403);
  assert.equal(s.body.error, "test_token");
  const fresh = "cd34".repeat(12);
  arm(w, fresh, Date.now() + 5000);
  assert.equal((await w.session([{ variant_id: V, quantity: 1 }], { tb: fresh })).status, 200);
  const real = Date.now;
  Date.now = () => real() + 10 * 60 * 1000;
  try { assert.equal((await w.session([{ variant_id: V, quantity: 1 }], { tb: fresh })).status, 403, "15 minutes later"); } finally { Date.now = real; }
});

test("replay: after the paid webhook the same token is refused, even if the KV key comes back", async () => {
  const w = world();
  arm(w);
  const s = await w.session([{ variant_id: V, quantity: 1 }], { tb: TOKEN });
  assert.equal((await w.hook("payment.succeeded", pay(s, { total: money("1.00") }))).result, "created");
  assert.equal((await w.session([{ variant_id: V, quantity: 1 }], { tb: TOKEN })).status, 403);
  arm(w); // a stale KV replica: the burn mark kept by the server still refuses it
  assert.equal((await w.session([{ variant_id: V, quantity: 1 }], { tb: TOKEN })).status, 403);
  // the same webhook delivered twice does not create a second order
  assert.equal(w.orders.length, 1);
});
