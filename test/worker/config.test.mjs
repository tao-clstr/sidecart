// Configuration, markets, products, gateway name, brand and Apple Pay file. fetch simulated.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../../worker/src/index.js";
import { problems, parseMarkets, currencyFor } from "../../worker/src/config.js";
import { APPLE_PAY_SOURCE } from "../../worker/src/apple-pay.js";
import { V, V2, APPLE_BODY, world, money, pay, refund } from "../support/world.mjs";

console.error = () => {};
const REQUIRED = ["WHOP_API_KEY", "WHOP_WEBHOOK_SECRET", "WHOP_COMPANY_ID", "WHOP_PRODUCT_ID", "SHOPIFY_STORE", "SHOPIFY_API_KEY", "SHOPIFY_API_SECRET", "DEFAULT_CURRENCY"];

test("missing configuration: every required name alone gives 503 on every route, nothing is called", async () => {
  const full = { ...world().env, MODE: "live", SHIPPING_CENTS: "0" };
  assert.deepEqual(problems(full), []);
  for (const k of [...REQUIRED, "SHIPPING_CENTS", "MODE"]) assert.deepEqual(problems({ ...full, [k]: "" }), [k], k);
  assert.deepEqual(problems({ ...full, SHIPPING_CENTS: "4.90" }), ["SHIPPING_CENTS"]);
  assert.deepEqual(problems({ ...full, DEFAULT_CURRENCY: "euro" }), ["DEFAULT_CURRENCY"]);
  assert.deepEqual(problems({ ...full, MARKET_CURRENCIES: "US-USD" }), ["MARKET_CURRENCIES"]);
  assert.deepEqual(problems({ ...full, SHOPIFY_STORE: "evil.example.com/x" }), ["SHOPIFY_STORE"]);
  for (const k of REQUIRED) {
    const w = world({ [k]: undefined });
    for (const [method, path] of [["GET", "/"], ["GET", "/api/health"], ["POST", "/api/session"], ["POST", "/webhooks/whop"]]) {
      const r = await worker.fetch(new Request("https://pay.test" + path, { method, body: method === "POST" ? "{}" : undefined }), w.env, {});
      assert.equal(r.status, 503, k + " " + path);
      assert.deepEqual(await r.json(), { error: "not_configured" });
    }
    assert.equal(w.configs.length + w.variants.length, 0);
  }
});

test("live mode without SHIPPING_CENTS is refused; '0' (free) written explicitly is accepted; test mode may leave it empty", async () => {
  const live = world({ MODE: "live" });
  assert.equal((await live.session()).status, 503);
  assert.equal((await live.get("/api/health")).status, 503);
  assert.equal(live.configs.length, 0);
  assert.deepEqual(problems({ ...live.env, SHIPPING_CENTS: "0" }), []);
  const test_ = world({ SHIPPING_CENTS: "" });
  assert.equal((await test_.get("/api/health")).status, 200);
  assert.equal((await test_.session()).body.shipping_cents, 0);
});

test("markets: parsing, per-country currency, default for the rest", () => {
  assert.deepEqual([...parseMarkets("US:USD, gb:gbp")], [["US", "USD"], ["GB", "GBP"]]);
  assert.equal(parseMarkets("").size, 0);
  assert.equal(parseMarkets("US:USD,bad"), null);
  const env = { DEFAULT_CURRENCY: "eur", MARKET_CURRENCIES: "US:USD,GB:GBP" };
  assert.deepEqual(["US", "GB", "de", "", undefined].map((c) => currencyFor(env, c)), ["USD", "GBP", "EUR", "EUR", "EUR"]);
});

test("multi-currency: each market gets its local Shopify price, plan and order currency; adaptive pricing only in the shop currency", async () => {
  const w = world({ MARKET_CURRENCIES: "US:USD,GB:GBP" });
  w.local = "GBP"; w.localPrice = "99.50";
  const gb = await w.session(undefined, { country: "GB" });
  assert.deepEqual([gb.body.currency, gb.body.total_cents, w.lastCountry], ["GBP", 19900, "GB"]);
  assert.deepEqual([w.variants[0].currency, w.variants[0].adaptive_pricing_enabled, w.variants[0].initial_price], ["gbp", false, 199]);
  assert.equal((await w.hook("payment.succeeded", pay(gb, { total: money("199.00", "gbp"), currency: "gbp" }))).result, "created");
  assert.deepEqual([w.orders[0].currency, w.orders[0].transactions[0].amountSet.shopMoney.currencyCode], ["GBP", "GBP"]);
  const fr = await w.session(undefined, { country: "FR" });
  assert.deepEqual([fr.body.currency, fr.body.total_cents], ["EUR", 24800]);
  assert.equal(w.variants.at(-1).adaptive_pricing_enabled, true);
  w.local = "USD"; // Shopify has no GBP price for this variant: refuse rather than guess
  assert.equal((await w.session(undefined, { country: "GB" })).status, 500);
});

test("another shop currency: DEFAULT_CURRENCY drives everything, and a mismatch with Shopify is refused", async () => {
  const w = world({ DEFAULT_CURRENCY: "USD", MARKET_CURRENCIES: "" });
  w.shopCurrency = "USD";
  const s = await w.session();
  assert.deepEqual([s.body.currency, s.body.total_cents, w.variants[0].currency], ["USD", 24800, "usd"]);
  assert.equal((await w.hook("payment.succeeded", pay(s, { total: money("248.00", "usd"), currency: "usd" }))).result, "created");
  assert.equal(w.orders[0].currency, "USD");
  w.shopCurrency = "EUR";
  assert.equal((await w.session()).status, 500);
});

test("products: '*' or empty allows every active product, a list allows only those, drafts are never sold with '*'", async () => {
  for (const all of ["*", "", " * "]) {
    const w = world({ SHOPIFY_PRODUCT_ID: all });
    w.productId = "gid://shopify/Product/777";
    assert.equal((await w.session()).status, 200, JSON.stringify(all));
    w.productStatus = "DRAFT";
    assert.equal((await w.session()).status, 400);
  }
  const list = world({ SHOPIFY_PRODUCT_ID: "5, 6" });
  assert.equal((await list.session()).body.error, "unknown_variant");
  const listOk = world({ SHOPIFY_PRODUCT_ID: "5,gid://shopify/Product/9" });
  assert.equal((await listOk.session()).status, 200);
  const live = world({ MODE: "live", SHIPPING_CENTS: "0", SHOPIFY_PRODUCT_ID: "9" });
  live.productStatus = "DRAFT";
  assert.equal((await live.session()).status, 400);
});

test("gateway name: default Whop, GATEWAY_NAME overrides on the order and the refund check", async () => {
  const w = world({ GATEWAY_NAME: "Pay Gateway" });
  const s = await w.session();
  await w.hook("payment.succeeded", pay(s));
  assert.equal(w.orders[0].transactions[0].gateway, "Pay Gateway");
  assert.equal((await w.hook("refund.created", refund(s))).result, "refunded");
  assert.equal(w.refunds[0].input.transactions[0].gateway, "Pay Gateway");
});

test("Apple Pay file: APPLE_PAY_ASSOC wins, else fetched unmodified from Whop, 502 when unavailable, nothing hardcoded", async () => {
  const path = "/.well-known/apple-developer-merchantid-domain-association";
  const own = world({ APPLE_PAY_ASSOC: "  custom-body " });
  const r = await own.get(path);
  assert.equal(await r.text(), "custom-body");
  assert.equal(own.apple, 0);
  const w = world({ APPLE_PAY_ASSOC: "" });
  const f = await w.get(path);
  assert.equal(f.status, 200);
  assert.equal(await f.text(), APPLE_BODY);
  assert.equal(f.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(w.apple, 1);
  assert.ok(APPLE_PAY_SOURCE.startsWith("https://whop.com/.well-known/apple-platform-integrator/"));
  w.appleDown = true;
  assert.equal((await w.get(path)).status, 502);
});

test("Meta is optional: no pixel or no token means no pixel script and no CAPI call", async () => {
  const noPixel = world({ META_PIXEL_ID: "", META_CAPI_TOKEN: "tok" });
  assert.ok(!(await (await noPixel.get("/")).text()).includes("fbevents.js"));
  const s = await noPixel.session(undefined, { mk: "1" });
  await noPixel.hook("payment.succeeded", pay(s));
  assert.equal(noPixel.capi.length, 0);
  const noToken = world({ META_PIXEL_ID: "1234567890", META_CAPI_TOKEN: "" });
  const s2 = await noToken.session(undefined, { mk: "1" });
  await noToken.hook("payment.succeeded", pay(s2));
  assert.equal(noToken.capi.length, 0);
  assert.equal(noToken.orders.length, 1);
});
