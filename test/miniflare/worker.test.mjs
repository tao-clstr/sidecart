// Integration test under Miniflare (the real workerd runtime): the Worker runs with a real Durable Object (SQLite) and a real KV
// namespace; every outgoing request goes to a local simulation of Whop and Shopify (outboundService). No real network.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Miniflare } from "miniflare";

const SRC = new URL("../../worker/src/index.js", import.meta.url).pathname;
const ROOT = new URL("../../worker/src/", import.meta.url).pathname;
const SECRET = "ws_miniflare_only";
const calls = { whopVariants: [], whopConfigs: [], orders: [], other: [] };
let mf;

// Simulated outside world
async function outside(req) {
  const u = new URL(req.url);
  const body = req.method === "POST" ? await req.text() : "";
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (u.hostname === "x.myshopify.com" && u.pathname === "/admin/oauth/access_token") return json({ access_token: "tok", expires_in: 86399 });
  if (u.hostname === "x.myshopify.com" && u.pathname.endsWith("/graphql.json")) {
    const { query, variables } = JSON.parse(body);
    if (query.includes("nodes(ids")) return json({ data: { shop: { currencyCode: "EUR" }, nodes: variables.ids.map((id) => ({ id, title: "Default Title", sku: "S", price: "30.00", contextualPricing: { price: { amount: "33.00", currencyCode: "USD" } }, availableForSale: true, product: { id: "gid://shopify/Product/9", title: "Item", status: "ACTIVE" } })) } });
    if (query.includes("orderCreate(")) { calls.orders.push(variables.order); return json({ data: { orderCreate: { userErrors: [], order: { id: "gid://shopify/Order/1", name: "#1001" } } } }); }
    if (query.includes("orders(first")) return json({ data: { orders: { nodes: [] } } });
  }
  if (u.hostname === "sandbox-api.whop.com") {
    if (u.pathname.endsWith("/variants")) { calls.whopVariants.push(JSON.parse(body)); return json({ id: "plan_1" }); }
    if (u.pathname.endsWith("/checkout_configurations")) { calls.whopConfigs.push(JSON.parse(body)); return json({ id: "ch_1" }); }
  }
  calls.other.push(req.url);
  return new Response("unmocked", { status: 599 });
}

before(async () => {
  mf = new Miniflare({ workers: [{
    name: "checkout", modules: true, modulesRules: [{ type: "ESModule", include: ["**/*.js"] }], scriptPath: SRC, modulesRoot: ROOT, compatibilityDate: "2026-08-01",
    kvNamespaces: ["PLANS"],
    durableObjects: { STATE: { className: "CheckoutState", useSQLite: true } },
    bindings: {
      MODE: "test", WHOP_API_KEY: "k", WHOP_WEBHOOK_SECRET: SECRET, WHOP_COMPANY_ID: "biz_TEST", WHOP_PRODUCT_ID: "prod_TEST",
      SHOPIFY_STORE: "x.myshopify.com", SHOPIFY_API_KEY: "a", SHOPIFY_API_SECRET: "b", SHOPIFY_PRODUCT_ID: "*", SHIPPING_CENTS: "0",
      DEFAULT_CURRENCY: "EUR", MARKET_CURRENCIES: "US:USD", BRAND_NAME: "Example Shop", SHOP_URL: "https://shop.example.com", SHOP_ORIGINS: "https://shop.example.com",
    },
    outboundService: outside,
  }] });
  await mf.ready;
});
after(async () => { await mf?.dispose(); });

const signed = (data, { id = "msg_1", secret = SECRET, type = "payment.succeeded" } = {}) => {
  const raw = JSON.stringify({ id: "m", type, api_version: "v1", account_id: "biz_TEST", data });
  const ts = String(Math.floor(Date.now() / 1000));
  return { body: raw, headers: { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": "v1," + createHmac("sha256", secret).update(`${id}.${ts}.${raw}`).digest("base64") } };
};

async function session(extra = {}) {
  const res = await mf.dispatchFetch("https://pay.test/api/session", { method: "POST", headers: { origin: "https://shop.example.com", "content-type": "application/json" }, body: JSON.stringify({ cart: [{ variant_id: "111111111", quantity: 2 }], ...extra }) });
  return { res, body: await res.json() };
}

test("GET /api/health answers in the real runtime", async () => {
  const res = await mf.dispatchFetch("https://pay.test/api/health");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, mode: "test" });
});

test("GET / serves the payment page with the brand; unknown route is 404", async () => {
  const res = await mf.dispatchFetch("https://pay.test/");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Checkout \| Example Shop/);
  assert.equal((await mf.dispatchFetch("https://pay.test/nope")).status, 404);
});

test("POST /api/session prices from Shopify, creates the Whop plan and configuration, answers CORS for the shop origin", async () => {
  const { res, body } = await session();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "https://shop.example.com");
  assert.deepEqual([body.currency, body.total_cents, body.checkoutConfiguration, body.environment], ["EUR", 6000, "ch_1", "sandbox"]);
  assert.equal(calls.whopVariants.at(-1).initial_price, 60);
  assert.match(calls.whopConfigs.at(-1).metadata.cko_sid, /^[0-9a-f-]{36}$/);
  const us = await session({ country: "US" });
  assert.deepEqual([us.body.currency, us.body.total_cents], ["USD", 6600]);
  assert.equal((await mf.dispatchFetch("https://pay.test/api/session", { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" })).status, 403);
});

test("signed payment.succeeded webhook creates the (simulated) Shopify order once; replay is a duplicate", async () => {
  await session();
  const sid = calls.whopConfigs.at(-1).metadata.cko_sid;
  const payment = { id: "pay_it1", account_id: "biz_TEST", status: "paid", currency: "eur", total: { amount: "60.00", currency: "eur" }, variant_id: "plan_1", metadata: { cko_sid: sid }, customer_email: "buyer@example.com", shipping_address: { name: "Ana Buyer", line1: "1 Main St", city: "Lyon", postal_code: "69001", country: "FR" } };
  const w = signed(payment);
  const r1 = await mf.dispatchFetch("https://pay.test/webhooks/whop", { method: "POST", headers: w.headers, body: w.body });
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { result: "created" });
  assert.equal(calls.orders.length, 1);
  assert.equal(calls.orders[0].financialStatus, "PAID");
  assert.ok(calls.orders[0].tags.includes("whop-pay_it1"));
  assert.equal(calls.orders[0].test, true);
  const r2 = await mf.dispatchFetch("https://pay.test/webhooks/whop", { method: "POST", headers: w.headers, body: w.body });
  assert.equal((await r2.json()).result, "duplicate");
  const w3 = signed(payment, { id: "msg_other" });
  assert.equal((await (await mf.dispatchFetch("https://pay.test/webhooks/whop", { method: "POST", headers: w3.headers, body: w3.body })).json()).result, "already");
  assert.equal(calls.orders.length, 1);
});

test("webhook with a wrong signature or a wrong amount creates nothing", async () => {
  await session();
  const sid = calls.whopConfigs.at(-1).metadata.cko_sid;
  const before = calls.orders.length;
  const base = { id: "pay_it2", account_id: "biz_TEST", status: "paid", currency: "eur", total: { amount: "60.00", currency: "eur" }, variant_id: "plan_1", metadata: { cko_sid: sid } };
  const bad = signed(base, { id: "msg_bad", secret: "ws_wrong" });
  assert.equal((await mf.dispatchFetch("https://pay.test/webhooks/whop", { method: "POST", headers: bad.headers, body: bad.body })).status, 401);
  const noHeaders = await mf.dispatchFetch("https://pay.test/webhooks/whop", { method: "POST", body: "{}" });
  assert.equal(noHeaders.status, 401);
  const cheap = signed({ ...base, id: "pay_it3", total: { amount: "1.00", currency: "eur" } }, { id: "msg_cheap" });
  assert.equal((await mf.dispatchFetch("https://pay.test/webhooks/whop", { method: "POST", headers: cheap.headers, body: cheap.body })).status, 422);
  assert.equal(calls.orders.length, before);
  assert.deepEqual(calls.other, []);
});
