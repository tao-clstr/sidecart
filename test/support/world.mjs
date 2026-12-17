// Fully simulated world: every outgoing fetch is mocked, any unexpected URL fails the test, no network call is ever made.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker, { CheckoutState } from "../../worker/src/index.js";
import { resetTokens } from "../../worker/src/shopify.js";

export const SECRET = "ws_test_only";
export const V = "111111111", V2 = "222222222";
export const realNow = Date.now;
export const APPLE_BODY = "apple-file-body-from-whop";

export function world(over = {}) {
  resetTokens();
  Date.now = realNow;
  const w = { capi: [], orders: [], refunds: [], variants: [], configs: [], tokens: 0, createCalls: 0, down: null, payments: {}, price: "124.00", seq: 0, search: 0, shopCurrency: "EUR", productStatus: "ACTIVE", productId: "gid://shopify/Product/9", apple: 0 };
  const objects = new Map();
  w.kv = null;
  const kv = new Map();
  w.kv = kv;
  w.env = {
    MODE: "test", WHOP_API_KEY: "k", WHOP_WEBHOOK_SECRET: SECRET, WHOP_COMPANY_ID: "biz_TEST", WHOP_PRODUCT_ID: "prod_TEST",
    SHOPIFY_STORE: "x.myshopify.com", SHOPIFY_API_KEY: "a", SHOPIFY_API_SECRET: "b", SHOPIFY_PRODUCT_ID: "9", SHIPPING_CENTS: "",
    DEFAULT_CURRENCY: "EUR", MARKET_CURRENCIES: "US:USD", BRAND_NAME: "Example Shop", SHOP_URL: "https://shop.example.com",
    PLANS: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) },
    STATE: {
      idFromName: (n) => n,
      get: (n) => {
        if (!objects.has(n)) {
          const m = new Map();
          objects.set(n, new CheckoutState({ storage: { get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)), delete: async (k) => m.delete(k) } }, w.env));
        }
        return objects.get(n);
      },
    },
    ...over,
  };
  const ok = (o, status = 200) => new Response(JSON.stringify(o), { status });
  globalThis.fetch = async (u, init) => {
    await new Promise((r) => setTimeout(r, 2));
    u = String(u);
    if (u.startsWith("https://whop.com/.well-known/apple-platform-integrator/")) { w.apple++; return w.appleDown ? new Response("no", { status: 500 }) : new Response(APPLE_BODY); }
    if (u.endsWith("/admin/oauth/access_token")) {
      assert.equal(init.body.get("grant_type"), "client_credentials");
      return ok({ access_token: "t" + ++w.tokens, expires_in: 86399 });
    }
    if (u === "https://x.myshopify.com/admin/api/2026-10/graphql.json") {
      const { query, variables: v } = JSON.parse(init.body);
      if (w.expireToken && init.headers["x-shopify-access-token"] === w.expireToken) return ok({}, 401);
      if (w.down === "before") return ok({}, 503);
      if (query.includes("nodes(ids")) {
        w.lastCountry = v.country;
        return ok({ data: { shop: { currencyCode: w.shopCurrency }, nodes: v.ids.map((id) => ([V, V2].includes(id.split("/").at(-1)) ? { id, title: "Blue / L", sku: "S", price: w.price, contextualPricing: { price: { amount: w.localPrice || "100.0", currencyCode: w.local || "USD" } }, availableForSale: true, product: { id: w.productId, title: "P", status: w.productStatus } } : null)) } });
      }
      if (query.includes("orderCreate(")) {
        w.createCalls++;
        if (w.down === "userError") return ok({ data: { orderCreate: { userErrors: [{ field: ["order"], message: "no" }], order: null } } });
        const o = { id: "gid://shopify/Order/" + (w.orders.length + 1), name: "#1", ...v.order };
        w.orders.push(o);
        if (w.down === "after") return ok({}, 502); // created at Shopify but the answer was lost
        return ok({ data: { orderCreate: { userErrors: [], order: { id: o.id, name: o.name } } } });
      }
      if (query.includes("orders(first")) { w.search++; return ok({ data: { orders: { nodes: w.orders.filter((o) => v.q.includes(o.tags[1])) } } }); }
      if (query.includes("order(id")) return ok({ data: { order: { id: v.id, refunds: w.refunds.map((r) => ({ id: r.id, note: r.input.note })), transactions: [{ id: "T1", kind: "SALE", status: "SUCCESS", gateway: w.gateway || w.env.GATEWAY_NAME || "Whop" }], lineItems: { nodes: [{ id: "L1", quantity: 2 }] } } } });
      if (query.includes("refundCreate(")) {
        assert.match(query, /@idempotent\(key: \$key\)/);
        const r = { id: "R" + (w.refunds.length + 1), key: v.key, input: v.input };
        w.refunds.push(r);
        if (w.down === "refundLost") return ok({}, 502);
        return ok({ data: { refundCreate: { userErrors: [], refund: { id: r.id } } } });
      }
    }
    if (u.startsWith("https://graph.facebook.com/")) {
      w.capi.push({ url: u, body: JSON.parse(init.body) });
      if (w.capiDown === "throw") throw new Error("network down");
      if (w.capiDown) return ok({ error: { message: "Invalid OAuth access token" } }, 400);
      return ok({ events_received: 1, fbtrace_id: "F" });
    }
    const api = "https://sandbox-api.whop.com/api/v1";
    if (u.startsWith(api)) {
      const b = init.body ? JSON.parse(init.body) : null;
      if (u === api + "/variants") { w.variants.push(b); return ok({ id: "plan_" + w.variants.length }); }
      if (u === api + "/checkout_configurations") { w.configs.push(b); return ok({ id: "ch_" + w.configs.length }); }
      if (u.startsWith(api + "/payments/")) return ok(w.payments[u.split("/").at(-1)] || { metadata: {} });
    }
    throw new Error("unmocked call " + u);
  };
  w.post = (path, body, headers = {}) => worker.fetch(new Request("https://pay.test" + path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers }), w.env, {});
  w.get = (path) => worker.fetch(new Request("https://pay.test" + path), w.env, {});
  w.session = async (cart = [{ variant_id: V, quantity: 2 }], extra = {}) => { const r = await w.post("/api/session", { cart, ...extra }); return { status: r.status, body: await r.json(), meta: w.configs.at(-1)?.metadata, plan: w.configs.at(-1)?.variant_id }; };
  w.hook = async (type, data, o = {}) => {
    const raw = JSON.stringify({ id: "m", type, api_version: "v1", account_id: o.account || "biz_TEST", data });
    const id = o.id || "msg_" + ++w.seq, ts = String(o.ts ?? Math.floor(Date.now() / 1000));
    const sig = o.sig || "v1," + createHmac("sha256", o.secret || SECRET).update(`${id}.${ts}.${raw}`).digest("base64");
    const r = await w.post("/webhooks/whop", o.tamper ? raw.replace("248.00", "248.01") : raw, { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": sig });
    return { status: r.status, ...(await r.json()) };
  };
  return w;
}
export const money = (amount, currency = "eur") => ({ amount, currency, decimals: 2, display_decimals: 2 });
export const pay = (s, over = {}) => ({ id: "pay_1", account_id: "biz_TEST", status: "paid", currency: "eur", total: money("248.00"), variant_id: s.plan, metadata: s.meta, customer_email: "buyer@example.com",
  shipping_address: { name: "Ana De Vries", line1: "1 Main St", line2: null, city: "Lyon", postal_code: "69001", state: null, country: "FR" }, ...over });
export const refund = (s, over = {}) => ({ id: "rf_1", status: "succeeded", amount: 248.0, currency: "eur", payment: { id: "pay_1", metadata: s.meta }, ...over });
