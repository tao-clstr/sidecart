// Currencies with 0 and 3 decimals next to the unchanged 2-decimal case: plan, total, webhook check, refund, CAPI, page, minimum.
import test from "node:test";
import assert from "node:assert/strict";
import { exponent, fromMinor, minCharge, shippingMinor, toMinor } from "../../worker/src/config.js";
import { world, money, pay, refund } from "../support/world.mjs";

test("exponents: ISO 4217 table, conversions both ways, inexact amounts refused", () => {
  for (const c of ["JPY", "KRW", "VND", "CLP", "ISK", "UGX", "PYG", "RWF", "XAF", "XOF", "XPF", "DJF", "GNF", "KMF", "VUV", "jpy"]) assert.equal(exponent(c), 0, c);
  for (const c of ["BHD", "KWD", "OMR", "JOD", "TND"]) assert.equal(exponent(c), 3, c);
  for (const c of ["EUR", "USD", "GBP", "AED", "", undefined]) assert.equal(exponent(c), 2, String(c));
  assert.equal(toMinor("124.00", "EUR"), 12400); assert.equal(toMinor("124.5", "EUR"), 12450); assert.equal(toMinor("124.005", "EUR"), null);
  assert.equal(toMinor("5000.0", "JPY"), 5000); assert.equal(toMinor("5000", "JPY"), 5000); assert.equal(toMinor("5000.50", "JPY"), null);
  assert.equal(toMinor("12.500", "KWD"), 12500); assert.equal(toMinor("12.5", "KWD"), 12500); assert.equal(toMinor("12.5005", "KWD"), null);
  assert.equal(fromMinor(12400, "EUR"), "124.00"); assert.equal(fromMinor(5000, "JPY"), "5000"); assert.equal(fromMinor(12500, "KWD"), "12.500");
  assert.deepEqual([minCharge("EUR"), minCharge("JPY"), minCharge("KWD")], [100, 1, 1000]);
  assert.equal(shippingMinor({ DEFAULT_CURRENCY: "EUR", SHIPPING_CENTS: "490" }, "EUR"), 490);
  assert.equal(shippingMinor({ DEFAULT_CURRENCY: "EUR", SHIPPING_CENTS: "490" }, "JPY"), 5); // same major amount, no FX
});

test("JPY shop (0 decimals): price, plan in whole yen, total, webhook amount check, order, refund, CAPI value", async () => {
  const w = world({ DEFAULT_CURRENCY: "JPY", MARKET_CURRENCIES: "", SHIPPING_CENTS: "500", META_PIXEL_ID: "1234567890", META_CAPI_TOKEN: "tok" });
  w.shopCurrency = "JPY"; w.price = "5000.0";
  const s = await w.session(undefined, { mk: "1" });
  assert.deepEqual([s.body.currency, s.body.exponent, s.body.total_cents, s.body.shipping_cents, s.body.lines[0].unit_cents], ["JPY", 0, 10500, 500, 5000]);
  assert.deepEqual([w.variants[0].currency, w.variants[0].initial_price, w.variants[0].title, w.variants[0].adaptive_pricing_enabled], ["jpy", 10500, "Order 10500 JPY", true]);
  const jpy = (a) => ({ amount: a, currency: "jpy", decimals: 0, display_decimals: 0 });
  assert.equal((await w.hook("payment.succeeded", pay(s, { currency: "jpy", total: jpy("105.00"), id: "pay_bad" }))).status, 422); // 2-decimal reading of 105 yen
  assert.equal((await w.hook("payment.succeeded", pay(s, { currency: "jpy", total: jpy("10500"), user: { id: "u" } }))).result, "created");
  const o = w.orders[0];
  assert.deepEqual([o.currency, o.transactions[0].amountSet.shopMoney, o.lineItems[0].priceSet.shopMoney, o.shippingLines[0].priceSet.shopMoney], ["JPY", { amount: "10500", currencyCode: "JPY" }, { amount: "5000", currencyCode: "JPY" }, { amount: "500", currencyCode: "JPY" }]);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([w.capi[0]?.body.data[0].custom_data.value, w.capi[0]?.body.data[0].custom_data.currency, w.capi[0]?.body.data[0].custom_data.contents[0].item_price], [10500, "JPY", 5000]);
  assert.equal((await w.hook("refund.created", refund(s, { amount: 2500, currency: "jpy" }))).result, "refunded"); // Whop number shape
  assert.equal(w.refunds[0].input.transactions[0].amount, "2500");
});

test("KWD shop (3 decimals): 12.500 -> 12500 fils, plan 25.0 major, exact webhook check, refund and CAPI in major units", async () => {
  const w = world({ DEFAULT_CURRENCY: "KWD", MARKET_CURRENCIES: "", SHIPPING_CENTS: "1500", META_PIXEL_ID: "1234567890", META_CAPI_TOKEN: "tok" });
  w.shopCurrency = "KWD"; w.price = "12.500";
  const s = await w.session(undefined, { mk: "1" });
  assert.deepEqual([s.body.exponent, s.body.total_cents, s.body.shipping_cents], [3, 26500, 1500]);
  assert.deepEqual([w.variants[0].currency, w.variants[0].initial_price, w.variants[0].title], ["kwd", 26.5, "Order 26.500 KWD"]);
  const kwd = (a) => ({ amount: a, currency: "kwd", decimals: 3, display_decimals: 3 });
  assert.equal((await w.hook("payment.succeeded", pay(s, { currency: "kwd", total: kwd("26.501"), id: "pay_off" }))).status, 422);
  assert.equal(w.orders.length, 0);
  assert.equal((await w.hook("payment.succeeded", pay(s, { currency: "kwd", total: kwd("26.50") }))).result, "created"); // 26.50 == 26.500
  assert.equal(w.orders.length, 1);
  assert.deepEqual([w.orders[0].transactions[0].amountSet.shopMoney, w.orders[0].lineItems[0].priceSet.shopMoney], [{ amount: "26.500", currencyCode: "KWD" }, { amount: "12.500", currencyCode: "KWD" }]);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([w.capi[0]?.body.data[0].custom_data.value, w.capi[0]?.body.data[0].custom_data.contents[0].item_price], [26.5, 12.5]);
  assert.equal((await w.hook("refund.created", refund(s, { amount: 1.234, currency: "kwd" }))).result, "refunded");
  assert.equal(w.refunds[0].input.transactions[0].amount, "1.234");
});

test("2 decimals unchanged, and a total under 1.00 of the currency is refused cleanly before any Whop call", async () => {
  const w = world(); const s = await w.session();
  assert.deepEqual([s.body.exponent, s.body.total_cents, w.variants[0].initial_price, w.variants[0].title], [2, 24800, 248, "Order 248.00 EUR"]);
  w.price = "0.99"; const lo = await w.session([{ variant_id: "111111111", quantity: 1 }]);
  assert.deepEqual([lo.status, lo.body.error], [400, "amount_too_small"]);
  assert.equal(w.variants.length, 1); assert.equal(w.configs.length, 1);
  w.price = "0.50"; assert.equal((await w.session([{ variant_id: "111111111", quantity: 2 }])).status, 200); // 2 x 0.50 = 1.00 allowed
  const j = world({ DEFAULT_CURRENCY: "JPY", MARKET_CURRENCIES: "" }); j.shopCurrency = "JPY"; j.price = "0";
  assert.equal((await j.session()).status, 500); // unreadable price (zero), existing behaviour
  j.price = "1"; assert.equal((await j.session([{ variant_id: "111111111", quantity: 1 }])).status, 200); // 1 yen = minimum
});

test("page: the order summary uses the exponent sent by the Worker", async () => {
  const w = world(); const t = await (await w.get("/")).text();
  assert.match(t, /Math\.pow\(10, exp\)/); assert.match(t, /s\.exponent/);
  assert.ok(!/\/ 100\b/.test(t));
});

test("automatic discount rounds to whole yen (0 decimals) and to the fil (3 decimals)", async () => {
  const P = "gid://shopify/Product/9";
  const disc = { automaticDiscount: { __typename: "DiscountAutomaticBasic", status: "ACTIVE", minimumRequirement: { greaterThanOrEqualToQuantity: "1" }, customerGets: { value: { percentage: 0.15 }, items: { products: { nodes: [{ id: P }] } } } } };
  for (const [cur, price, want] of [["JPY", "999", 849], ["KWD", "12.345", 10493], ["EUR", "9.99", 849]]) { // 999*.85=849.15 ; 12345*.85=10493.25 ; 999*.85=849.15
    const w = world({ DEFAULT_CURRENCY: cur, MARKET_CURRENCIES: "" });
    const inner = globalThis.fetch;
    globalThis.fetch = async (u, init) => {
      if (String(u).endsWith("/graphql.json") && JSON.parse(init.body).query.includes("nodes(ids")) {
        const { variables: v } = JSON.parse(init.body);
        return new Response(JSON.stringify({ data: { shop: { currencyCode: cur }, automaticDiscountNodes: { nodes: [disc] }, nodes: v.ids.map((id) => ({ id, title: "T", sku: "S", price, availableForSale: true, product: { id: P, title: "P", status: "ACTIVE" } })) } }), { status: 200 });
      }
      return inner(u, init);
    };
    assert.equal((await w.session([{ variant_id: "111111111", quantity: 1 }])).body.total_cents, want, cur);
  }
});
