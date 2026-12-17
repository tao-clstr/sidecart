// Core behaviour of the generic Worker. fetch is fully simulated: any unexpected URL fails the test, no network call.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../../worker/src/index.js";
import { problems, toCents } from "../../worker/src/config.js";
import { parseCart } from "../../worker/src/catalog.js";
import { V, V2, realNow, world, money, pay, refund } from "../support/world.mjs";

console.error = () => {};

test("cart: quantities bounded, malformed shapes refused", () => {
  assert.deepEqual(parseCart([{ variant_id: 111111111, quantity: 1 }, { variant_id: V, quantity: 2 }]), [{ variant_id: V, quantity: 3 }]);
  for (const bad of [null, [], [{ variant_id: V, quantity: 0 }], [{ variant_id: V, quantity: -1 }], [{ variant_id: V, quantity: 1.5 }], [{ variant_id: V, quantity: "1" }], [{ variant_id: V, quantity: 6 }], [{ variant_id: V, quantity: 3 }, { variant_id: V, quantity: 3 }], [{ variant_id: "x", quantity: 1 }], [{ variant_id: "333333331", quantity: 5 }, { variant_id: "333333332", quantity: 5 }, { variant_id: V, quantity: 1 }]]) assert.equal(parseCart(bad), null);
  assert.equal(toCents("124.00"), 12400); assert.equal(toCents("124.5"), 12450); assert.equal(toCents("124.005"), null); assert.equal(toCents("-1"), null); assert.equal(toCents(undefined), null);
});

test("forged price: the client price is ignored, the Shopify price is charged", async () => {
  const w = world();
  const s = await w.session([{ variant_id: V, quantity: 2, price: 1, unit_cents: 1 }], { total_cents: 1, price: "0.01", utm: { utm_source: "ig<script>" } });
  assert.equal(s.status, 200);
  assert.equal(s.body.total_cents, 24800);
  assert.equal(w.variants[0].initial_price, 248);
  assert.equal(w.variants[0].currency, "eur");
  assert.equal(w.variants[0].adaptive_pricing_enabled, true);
  assert.ok(w.variants[0].title.length <= 30);
  assert.equal(s.meta.cart, V + ":2");
  assert.ok(!/[<>]/.test(s.meta.utm_source));
  w.price = "99.00";
  assert.equal((await w.session()).body.total_cents, 19800);
});

test("session: shipping added, several variants, foreign variant and foreign origin refused, plan cached per amount", async () => {
  const w = world({ SHIPPING_CENTS: "490" });
  const s = await w.session([{ variant_id: V, quantity: 1 }, { variant_id: V2, quantity: 1 }]);
  assert.equal(s.body.total_cents, 25290);
  await w.session([{ variant_id: V2, quantity: 2 }]);
  assert.equal(w.variants.length, 1);
  assert.equal((await w.session([{ variant_id: "999999999", quantity: 1 }])).status, 400);
  assert.equal((await w.post("/api/session", { cart: [{ variant_id: V, quantity: 1 }] }, { origin: "https://evil.test" })).status, 403);
});

test("session: allowed shop origins get CORS, lookalike origins are refused, return URL stays on the payment host", async () => {
  const w = world({ SHOP_ORIGINS: "https://shop.example.com,https://www.shop.example.com" });
  for (const origin of ["https://shop.example.com", "https://www.shop.example.com"]) {
    const r = await w.post("/api/session", { cart: [{ variant_id: V, quantity: 1 }] }, { origin });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("access-control-allow-origin"), origin);
    assert.equal((await r.json()).returnUrl, "https://pay.test/return");
  }
  assert.equal((await w.post("/api/session", { cart: [{ variant_id: V, quantity: 1 }] }, { origin: "https://shop.example.com.evil.test" })).status, 403);
  const pre = await worker.fetch(new Request("https://pay.test/api/session", { method: "OPTIONS", headers: { origin: "https://shop.example.com" } }), w.env, {});
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "https://shop.example.com");
});

test("bad signature, altered body, missing headers: 401 and no order", async () => {
  const w = world(); const s = await w.session();
  assert.equal((await w.hook("payment.succeeded", pay(s), { secret: "other" })).status, 401);
  assert.equal((await w.hook("payment.succeeded", pay(s), { tamper: true })).status, 401);
  assert.equal((await w.hook("payment.succeeded", pay(s), { sig: "v1," })).status, 401);
  assert.equal((await w.post("/webhooks/whop", "{}")).status, 401);
  assert.equal(w.createCalls, 0);
});

test("replay: timestamp outside 5 minutes refused, same webhook id or same payment never makes a second order", async () => {
  const w = world(); const s = await w.session();
  const now = Math.floor(Date.now() / 1000);
  assert.equal((await w.hook("payment.succeeded", pay(s), { ts: now - 301 })).status, 401);
  assert.equal((await w.hook("payment.succeeded", pay(s), { ts: now + 302 })).status, 401);
  assert.equal((await w.hook("payment.succeeded", pay(s), { id: "msg_A" })).result, "created");
  assert.equal((await w.hook("payment.succeeded", pay(s), { id: "msg_A" })).result, "duplicate");
  assert.equal((await w.hook("payment.succeeded", pay(s), { id: "msg_B" })).result, "already");
  assert.equal(w.orders.length, 1);
});

test("order: paid, Whop reference, frozen prices, Whop address, test flag in test mode", async () => {
  const w = world(); const s = await w.session();
  await w.hook("payment.succeeded", pay(s));
  const o = w.orders[0];
  assert.equal(o.financialStatus, "PAID");
  assert.equal(o.transactions[0].amountSet.shopMoney.amount, "248.00");
  assert.equal(o.transactions[0].gateway, "Whop");
  assert.ok(o.tags.includes("whop-pay_1"));
  assert.ok(o.customAttributes.some((a) => a.key === "whop_payment_id" && a.value === "pay_1"));
  assert.ok(o.customAttributes.some((a) => a.key === "whop_session"));
  assert.equal(o.lineItems[0].priceSet.shopMoney.amount, "124.00");
  assert.deepEqual([o.shippingAddress.firstName, o.shippingAddress.lastName, o.shippingAddress.countryCode], ["Ana De", "Vries", "FR"]);
  assert.equal(o.test, true);
  const s2 = await w.session();
  await w.hook("payment.succeeded", pay(s2, { id: "pay_2", shipping_address: null }));
  assert.ok(w.orders[1].tags.includes("address-missing"));
});

test("two simultaneous webhooks (and ten): one single order", async () => {
  const w = world(); const s = await w.session();
  const r = await Promise.all(Array.from({ length: 10 }, () => w.hook("payment.succeeded", pay(s))));
  assert.ok(r.every((x) => x.status === 200));
  assert.equal(r.filter((x) => x.result === "created").length, 1);
  assert.equal(w.createCalls, 1);
});

test("wrong amount, currency, plan, status or business: 422/403 and no order", async () => {
  const w = world(); const s = await w.session();
  for (const bad of [{ total: money("1.00") }, { total: money("248.01") }, { total: money("248.00", "usd") }, { presentment_total: money("1.00") }, { total: null }, { variant_id: "plan_x" }, { status: "open" }])
    assert.equal((await w.hook("payment.succeeded", pay(s, bad))).status, 422, JSON.stringify(bad));
  assert.equal((await w.hook("payment.succeeded", pay(s), { account: "biz_OTHER" })).status, 403);
  assert.equal((await w.hook("payment.succeeded", pay(s, { account_id: "biz_OTHER" }))).status, 403);
  assert.equal((await w.hook("payment.succeeded", pay(s, { metadata: { cko_sid: "unknown" } }))).status, 422);
  assert.equal((await w.hook("payment.succeeded", pay(s, { metadata: {} }))).result, "ignored");
  assert.equal(w.createCalls, 0);
});

test("Shopify down then back: non-2xx, then a single order", async () => {
  const w = world(); const s = await w.session();
  w.down = "before";
  assert.equal((await w.hook("payment.succeeded", pay(s), { id: "msg_A" })).status, 503);
  w.down = null;
  assert.equal((await w.hook("payment.succeeded", pay(s), { id: "msg_A" })).status, 503); // unknown outcome, too early
  assert.equal(w.createCalls, 0);
  Date.now = () => realNow() + 130000;
  assert.equal((await w.hook("payment.succeeded", pay(s), { id: "msg_A" })).result, "created");
  assert.equal(w.search, 1);
  assert.equal(w.orders.length, 1);
});

test("Shopify answer lost after creation: the retry finds the order, no duplicate", async () => {
  const w = world(); const s = await w.session();
  w.down = "after";
  assert.equal((await w.hook("payment.succeeded", pay(s))).status, 503);
  w.down = null;
  Date.now = () => realNow() + 130000;
  assert.equal((await w.hook("payment.succeeded", pay(s))).status, 200);
  assert.equal(w.orders.length, 1);
  assert.equal(w.createCalls, 1);
});

test("clean Shopify refusal (userErrors): non-2xx then immediate retry", async () => {
  const w = world(); const s = await w.session();
  w.down = "userError";
  assert.equal((await w.hook("payment.succeeded", pay(s))).status, 503);
  w.down = null;
  assert.equal((await w.hook("payment.succeeded", pay(s))).result, "created");
  assert.equal(w.orders.length, 1);
});

test("Shopify token: kept, renewed before 24 h and on 401", async () => {
  const w = world();
  await w.session(); await w.session();
  assert.equal(w.tokens, 1);
  Date.now = () => realNow() + 86200 * 1000;
  await w.session();
  assert.equal(w.tokens, 2);
  w.expireToken = "t2";
  assert.equal((await w.session()).status, 200);
  assert.equal(w.tokens, 3);
});

test("full refund: one write, Whop gateway, no restock, replay and concurrency included", async () => {
  const w = world(); const s = await w.session();
  await w.hook("payment.succeeded", pay(s));
  const r = await Promise.all([w.hook("refund.created", refund(s)), w.hook("refund.updated", refund(s)), w.hook("refund.created", refund(s))]);
  assert.ok(r.every((x) => x.status === 200));
  assert.equal(w.refunds.length, 1);
  const i = w.refunds[0].input;
  assert.deepEqual(i.transactions, [{ orderId: "gid://shopify/Order/1", parentId: "T1", kind: "REFUND", gateway: "Whop", amount: "248.00" }]);
  assert.equal(i.refundLineItems[0].restockType, "NO_RESTOCK");
  assert.equal(i.notify, false);
  assert.match(w.refunds[0].key, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("refund: partial, lost answer, Money shape, refused cases", async () => {
  const w = world(); const s = await w.session();
  await w.hook("payment.succeeded", pay(s));
  assert.equal((await w.hook("refund.created", refund(s, { id: "rf_p", status: "pending" }))).result, "not_final");
  w.down = "refundLost";
  assert.equal((await w.hook("refund.created", refund(s, { id: "rf_a", amount: 10 }))).status, 503);
  w.down = null;
  assert.equal((await w.hook("refund.created", refund(s, { id: "rf_a", amount: 10 }))).status, 200);
  assert.equal(w.refunds.length, 1);
  assert.equal((await w.hook("refund.created", { id: "rf_b", status: "succeeded", payment_id: "pay_1", original_amount: money("5.50") })).result, "refunded");
  assert.equal(w.refunds[1].input.transactions[0].amount, "5.50");
  assert.equal(w.refunds[1].input.refundLineItems, undefined);
  assert.equal((await w.hook("refund.created", refund(s, { id: "rf_c", currency: "usd" }))).status, 422);
  assert.equal((await w.hook("refund.created", refund(s, { id: "rf_d", amount: 999 }))).status, 422);
  w.gateway = "shopify_payments"; // never record a refund on a real Shopify gateway
  assert.equal((await w.hook("refund.created", refund(s, { id: "rf_e", amount: 1 }))).status, 503);
  assert.equal(w.refunds.length, 2);
});

test("refund before the order: Whop retries (409); another sale of the account: ignored", async () => {
  const w = world(); const s = await w.session();
  assert.equal((await w.hook("refund.created", refund(s))).status, 409);
  await w.hook("payment.succeeded", pay(s));
  assert.equal((await w.hook("refund.created", refund(s))).result, "refunded");
  assert.equal((await w.hook("refund.created", refund(s, { id: "rf_z", payment: { id: "pay_z", metadata: {} } }))).result, "ignored");
  w.payments.pay_y = { metadata: { cko_sid: "s" } };
  assert.equal((await w.hook("refund.created", { id: "rf_y", status: "succeeded", payment_id: "pay_y", amount: money("1.00") })).status, 409);
  assert.equal((await w.hook("refund.created", { id: "rf_x", status: "succeeded", payment_id: "pay_x", amount: money("1.00") })).result, "ignored");
});

test("need_lookup does not consume the webhook id", async () => {
  const w = world(); const s = await w.session();
  w.payments.pay_1 = { metadata: s.meta };
  const r = { id: "rf_1", status: "succeeded", payment_id: "pay_1", original_amount: money("248.00") };
  assert.equal((await w.hook("refund.created", r, { id: "msg_R" })).status, 409);
  await w.hook("payment.succeeded", pay(s));
  assert.equal((await w.hook("refund.created", r, { id: "msg_R" })).result, "refunded");
});

test("US market: local Shopify price, USD plan without conversion, USD order and refund", async () => {
  const w = world(); const s = await w.session(undefined, { country: "US" });
  assert.deepEqual([s.body.currency, s.body.total_cents], ["USD", 20000]);
  assert.deepEqual([w.variants[0].currency, w.variants[0].adaptive_pricing_enabled], ["usd", false]);
  assert.equal((await w.hook("payment.succeeded", pay(s, { total: money("200.00"), id: "pay_x" }))).status, 422);
  assert.equal((await w.hook("payment.succeeded", pay(s, { total: money("199.00", "usd"), currency: "usd", id: "pay_y" }))).status, 422);
  assert.equal((await w.hook("payment.succeeded", pay(s, { total: money("185.00"), presentment_total: money("200.00", "usd") }))).result, "created"); // settled in EUR
  assert.deepEqual([w.orders[0].currency, w.orders[0].transactions[0].amountSet.shopMoney], ["USD", { amount: "200.00", currencyCode: "USD" }]);
  assert.equal((await w.hook("refund.created", refund(s, { amount: 200, currency: "usd" }))).result, "refunded");
  assert.deepEqual([w.refunds[0].input.currency, w.refunds[0].input.transactions[0].amount], ["USD", "200.00"]);
  w.local = "EUR";
  assert.equal((await w.session(undefined, { country: "US" })).status, 500);
});

test("adaptive pricing: paid in GBP, order in the shop currency, pro rata refund", async () => {
  const w = world(); const s = await w.session(undefined, { country: "DE" });
  assert.equal(s.body.currency, "EUR");
  assert.equal((await w.hook("payment.succeeded", pay(s, { total: money("1.00", "gbp"), currency: "gbp", usd_total: money("1.30", "usd"), id: "pay_z" }))).status, 422);
  assert.equal((await w.hook("payment.succeeded", pay(s, { presentment_total: money("220.00", "gbp") }))).result, "created");
  assert.equal(w.orders[0].currency, "EUR");
  assert.equal((await w.hook("refund.created", refund(s, { amount: 110, currency: "gbp" }))).result, "refunded");
  assert.equal(w.refunds[0].input.transactions[0].amount, "124.00");
  assert.equal((await w.hook("payment.succeeded", pay(s, { id: "pay_2", total: money("220.00", "gbp"), currency: "gbp", presentment_total: money("220.00", "gbp"), usd_total: money("275.00", "usd") }))).result, "created");
});

test("automatic 'buy N' discounts are re-applied from Shopify, best one only, add-ons outside the discounted product untouched", async () => {
  const P = "gid://shopify/Product/9", OTHER = "gid://shopify/Product/8";
  const price = { [V]: ["50.00", P], [V2]: ["5.00", OTHER] };
  const disc = (pct, min) => ({ automaticDiscount: { __typename: "DiscountAutomaticBasic", status: "ACTIVE", minimumRequirement: { greaterThanOrEqualToQuantity: String(min) }, customerGets: { value: { percentage: pct }, items: { products: { nodes: [{ id: P }] } } } } });
  const w = world({ SHOPIFY_PRODUCT_ID: "8,9" });
  const inner = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    if (String(u).endsWith("/graphql.json") && JSON.parse(init.body).query.includes("nodes(ids")) {
      const { variables: v } = JSON.parse(init.body);
      return new Response(JSON.stringify({ data: { shop: { currencyCode: "EUR" }, automaticDiscountNodes: { nodes: [disc(0.05, 2), disc(0.1, 3)] },
        nodes: v.ids.map((id) => { const [p, pid] = price[id.split("/").at(-1)]; return { id, title: "T", sku: "S", price: p, contextualPricing: { price: { amount: p, currencyCode: "USD" } }, availableForSale: true, product: { id: pid, title: "P", status: "ACTIVE" } }; }) } }), { status: 200 });
    }
    return inner(u, init);
  };
  const tot = async (cart) => (await w.session(cart)).body.total_cents;
  assert.equal(await tot([{ variant_id: V, quantity: 1 }]), 5000);
  assert.equal(await tot([{ variant_id: V, quantity: 2 }]), 2 * 4750);
  assert.equal(await tot([{ variant_id: V, quantity: 3 }]), 3 * 4500);
  assert.equal(await tot([{ variant_id: V, quantity: 3 }, { variant_id: V2, quantity: 1 }]), 3 * 4500 + 500);
});

test("pages: valid JS, escaped brand and shop URL, no price in the theme snippet, brand-free when BRAND_NAME is empty", async () => {
  const w = world({ SHOP_URL: 'https://shop.test/"><script>', BRAND_NAME: 'Acme <b>"Store"' });
  for (const p of ["/", "/return"]) {
    const r = await w.get(p);
    const t = await r.text();
    assert.equal(r.status, 200);
    assert.ok(!t.includes('"><script>'));
    assert.ok(!t.includes("<b>"));
    assert.ok(t.includes("Checkout | Acme &#60;b&#62;&#34;Store&#34;"));
    for (const m of t.matchAll(/<script(?: type="module")?>([\s\S]*?)<\/script>/g)) new (Object.getPrototypeOf(async function () {}).constructor)(m[1]);
  }
  const bare = await (await world({ BRAND_NAME: "" }).get("/")).text();
  assert.match(bare, /<title>Checkout<\/title>/);
  const l = readFileSync(new URL("../../theme/snippets/sidecart-checkout.liquid", import.meta.url), "utf8");
  const js = /<script>([\s\S]*?)<\/script>/.exec(l)[1];
  assert.ok(!/price/i.test(js));
});
