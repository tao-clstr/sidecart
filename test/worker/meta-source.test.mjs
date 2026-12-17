// Meta CAPI/pixel, buyer source, theme snippets. fetch simulated.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import worker from "../../worker/src/index.js";
import { norm, sha256, cleanFb } from "../../worker/src/meta.js";
import { cleanSource, sourceTags } from "../../worker/src/source.js";
import { V, world, pay } from "../support/world.mjs";

console.error = () => {};
const META = { META_PIXEL_ID: "1234567890123456", META_CAPI_TOKEN: "tok_test" };
const hex = (v) => createHash("sha256").update(v).digest("hex");
const FBP = "fb.1.1764800000000.123456789", FBC = "fb.1.1764800000000.IwAR0abc";
async function metaSession(w, extra = { mk: "1" }) {
  const r = await w.post("/api/session", { cart: [{ variant_id: V, quantity: 2 }], fbp: FBP, fbc: FBC, eid: "InitiateCheckout.abc.123", ...extra }, { "cf-connecting-ip": "203.0.113.9", "user-agent": "UA/1.0" });
  assert.equal(r.status, 200);
  return { meta: w.configs.at(-1).metadata, plan: w.configs.at(-1).variant_id };
}
const snippet = (name) => readFileSync(new URL("../../theme/snippets/" + name, import.meta.url), "utf8");

test("Meta: SHA-256 hashing and normalisation of customer data", async () => {
  assert.equal(await sha256("buyer@example.com"), hex("buyer@example.com"));
  assert.equal(norm.em("  Buyer@Example.COM "), "buyer@example.com");
  assert.equal(norm.ph("+33 (0)6 12-34-56-78"), "330612345678");
  assert.equal(norm.ph("0033 612345678"), "33612345678");
  assert.equal(norm.name(" Anne-Marie "), "annemarie");
  assert.equal(norm.ct("Saint Étienne"), "saintétienne");
  assert.equal(norm.zp("94105-1234", "US"), "94105");
  assert.equal(norm.zp("SW1A 1AA", "GB"), "sw1a1aa");
  assert.equal(norm.country("FR"), "fr");
  assert.equal(norm.country("France"), "");
  assert.equal(cleanFb(FBP), FBP);
  assert.equal(cleanFb("fb.1.x<script>"), "");
});

test("Meta: CAPI Purchase on successful payment, full payload, optional test_event_code, source URL from SHOP_URL", async () => {
  const w = world(META);
  const s = await metaSession(w);
  const p = pay(s, { customer_email: " Buyer@Example.com ", paid_at: new Date(Date.now() - 60000).toISOString(), user: { id: "user_X1" }, shipping_address: { ...pay(s).shipping_address, phone: "+33 6 12 34 56 78" } });
  assert.equal((await w.hook("payment.succeeded", p)).result, "created");
  assert.equal(w.capi.length, 1);
  const { url, body } = w.capi[0];
  assert.equal(url, "https://graph.facebook.com/v21.0/1234567890123456/events");
  assert.equal(body.access_token, "tok_test");
  assert.equal(body.test_event_code, undefined);
  const e = body.data[0];
  assert.equal(e.event_name, "Purchase");
  assert.equal(e.event_id, "pay_1");
  assert.equal(e.action_source, "website");
  assert.equal(e.event_source_url, "https://shop.example.com/");
  assert.ok(Math.abs(e.event_time - Math.floor((Date.now() - 60000) / 1000)) <= 2);
  assert.deepEqual(e.custom_data, { value: 248, currency: "EUR", content_type: "product", content_ids: [V], contents: [{ id: V, quantity: 2, item_price: 124 }], num_items: 2, order_id: "pay_1" });
  const u = e.user_data;
  assert.deepEqual(u.em, [hex("buyer@example.com")]);
  assert.deepEqual(u.ph, [hex("33612345678")]);
  assert.deepEqual(u.fn, [hex("anade")]);
  assert.deepEqual(u.ln, [hex("vries")]);
  assert.deepEqual(u.ct, [hex("lyon")]);
  assert.deepEqual(u.zp, [hex("69001")]);
  assert.deepEqual(u.country, [hex("fr")]);
  assert.deepEqual(u.external_id, [hex("user_x1")]);
  assert.equal(u.fbp, FBP); assert.equal(u.fbc, FBC);
  assert.equal(u.client_ip_address, "203.0.113.9"); assert.equal(u.client_user_agent, "UA/1.0");
  for (const k of ["em", "ph", "fn", "ln", "ct", "zp", "country", "external_id"]) assert.match(u[k][0], /^[0-9a-f]{64}$/);

  const w2 = world({ ...META, META_TEST_EVENT_CODE: "TEST123", SHOP_URL: "" });
  const s2 = await metaSession(w2);
  await w2.hook("payment.succeeded", pay(s2));
  assert.equal(w2.capi[0].body.test_event_code, "TEST123");
  assert.equal(w2.capi[0].body.data[0].event_source_url, undefined);
});

test("Meta: one Purchase per payment (replay, other webhook id, concurrency)", async () => {
  const w = world(META);
  const s = await metaSession(w);
  const p = pay(s);
  await Promise.all(Array.from({ length: 5 }, (_, i) => w.hook("payment.succeeded", p, { id: "msg_C" + (i % 2) })));
  assert.equal((await w.hook("payment.succeeded", p, { id: "msg_C0" })).result, "duplicate");
  assert.equal((await w.hook("payment.succeeded", p, { id: "msg_new" })).result, "already");
  assert.equal(w.orders.length, 1);
  assert.equal(w.capi.length, 1);
  assert.equal(w.capi[0].body.data[0].event_id, "pay_1");
});

test("Meta: a CAPI failure (Meta error or network) never blocks the order; no marketing consent, no send", async () => {
  for (const down of ["http", "throw"]) {
    const w = world(META);
    w.capiDown = down;
    const s = await metaSession(w);
    const r = await w.hook("payment.succeeded", pay(s));
    assert.equal(r.status, 200); assert.equal(r.result, "created");
    assert.equal(w.orders.length, 1); assert.equal(w.capi.length, 1);
  }
  const w = world(META);
  const s = await metaSession(w, { mk: "0" });
  assert.equal((await w.hook("payment.succeeded", pay(s))).result, "created");
  assert.equal(w.capi.length, 0);
});

test("Meta: payment page pixel only with a pixel id, valid JS, same eventID as the CAPI Purchase", async () => {
  const w = world(META);
  for (const p of ["/", "/return"]) {
    const t = await (await w.get(p)).text();
    assert.match(t, /fbq\("init", "1234567890123456"\)/);
    assert.match(t, /sidecart_purchase_/);
    for (const m of t.matchAll(/<script(?: type="module")?>([\s\S]*?)<\/script>/g)) new (Object.getPrototypeOf(async function () {}).constructor)(m[1]);
  }
  assert.ok(!(await (await world().get("/")).text()).includes("fbevents.js"));
});

test("Meta pixel snippet: valid JS, consent before fbq, events present, inert unless the token is a number", () => {
  const l = snippet("sidecart-meta-pixel.liquid");
  const js = /<script>([\s\S]*?)<\/script>/.exec(l)[1].replace(/\{%-?[\s\S]*?-?%\}/g, "").replace(/\{\{.*?\}\}/g, '"1"');
  new Function(js);
  for (const k of ["marketingAllowed", "visitorConsentCollected", "'PageView'", "'ViewContent'", "'AddToCart'", "'InitiateCheckout'", "eventID", "_fbp", "fbclid"]) assert.ok(js.includes(k), k);
  assert.ok(js.indexOf("fbq('init'") > js.indexOf("function load"));
  assert.match(l, /assign sidecart_pixel_id = '\{\{PIXEL_ID\}\}'/);
  assert.match(l, /sidecart_pixel_num > 9999/);
});

test("source: cleaning, fixed keys, short values, in-app browser", () => {
  const FULL = { first: { referrer: "https://l.example.net/", landing: "/p?utm_source=ig", utm_source: "ig", utm_medium: "social", utm_campaign: "launch", utm_content: "Clip 42", utm_term: "t", fbclid: "AbC", ttclid: "tt1", gclid: "g1", at: "2026-12-10T10:00:00.000Z", evil: "x" }, last: { referrer: "https://t.example.net/x", landing: "/", utm_source: "tiktok", utm_content: "clip7" }, ua: "Mozilla/5.0 Instagram 300.0", inapp: "instagram" };
  const c = cleanSource({ ...FULL, first: { ...FULL.first, referrer: "r".repeat(900), at: "not a date" } });
  assert.equal(c.first_utm_source, "ig");
  assert.equal(c.last_utm_source, "tiktok");
  assert.equal(c.first_referrer.length, 255);
  assert.equal(c.first_visit_at, undefined);
  assert.equal(c.in_app_browser, "instagram");
  assert.ok(!("first_evil" in c));
  assert.deepEqual(cleanSource(undefined), {});
  assert.deepEqual(cleanSource("x"), {});
  assert.equal(cleanSource({ inapp: "<script>" }).in_app_browser, "no");
  assert.deepEqual(sourceTags(c, {}), ["src-ig", "clip-clip-42"]);
  assert.deepEqual(sourceTags({ last_utm_source: "TikTok" }, {}), ["src-tiktok"]);
  assert.deepEqual(sourceTags({}, { utm_content: "abc" }), ["clip-abc"]);
  assert.deepEqual(sourceTags({}, {}), []);
});

test("source: session -> Whop metadata (max 50 keys, 500 chars) -> Shopify order attributes and tags; worst case stays under the limits", async () => {
  const SRC = { first: { utm_source: "ig", utm_content: "Clip 42", fbclid: "AbC", at: "2026-12-10T10:00:00.000Z" }, last: { referrer: "https://t.example.net/x", utm_source: "tiktok" }, ua: "UA", inapp: "instagram" };
  const w = world();
  const s = await w.session(undefined, { utm: { utm_source: "ig" }, src: SRC });
  assert.equal(s.status, 200);
  assert.equal(s.meta.first_utm_content, "Clip 42");
  assert.equal(s.meta.first_visit_at, "2026-12-10T10:00:00.000Z");
  assert.ok(s.meta.cko_sid && s.meta.cart && s.meta.total_cents && s.meta.utm_source === "ig");
  await w.hook("payment.succeeded", pay(s));
  const o = w.orders[0];
  const attr = Object.fromEntries(o.customAttributes.map((a) => [a.key, a.value]));
  assert.equal(attr.whop_payment_id, "pay_1");
  assert.equal(attr.first_utm_source, "ig");
  assert.equal(attr.last_utm_source, "tiktok");
  assert.equal(attr.first_fbclid, "AbC");
  assert.equal(attr.in_app_browser, "instagram");
  assert.ok(o.tags.includes("whop") && o.tags.includes("whop-pay_1") && o.tags.includes("src-ig") && o.tags.includes("clip-clip-42"));

  const big = { first: {}, last: {}, ua: "u".repeat(999), inapp: "tiktok" };
  for (const side of ["first", "last"]) for (const k of ["referrer", "landing", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid", "ttclid", "gclid"]) big[side][k] = "é".repeat(400);
  big.first.at = "2026-12-10T10:00:00.000Z";
  const worst = await w.session(undefined, { utm: { utm_source: "a", utm_medium: "b", utm_campaign: "c", utm_content: "d", utm_term: "e" }, src: big });
  assert.ok(Object.keys(worst.meta).length <= 50);
  assert.ok(Object.values(worst.meta).every((v) => String(v).length <= 500));
  const plain = await w.session();
  assert.deepEqual(Object.keys(plain.meta).sort(), ["cart", "cko_sid", "total_cents"]);
  await w.hook("payment.succeeded", pay(plain, { id: "pay_9" }));
  assert.ok(!w.orders[1].tags.some((t) => /^(src|clip)-/.test(t)));
});

function renderCheckoutSnippet(url) {
  return snippet("sidecart-checkout.liquid").replace(/\{\{PAY_URL\}\}/g, url);
}
const jsOf = (liquid) => /<script>([\s\S]*?)<\/script>/.exec(liquid)[1].replace(/\{\{ sidecart_pay_url \| json \}\}/, '"https://pay.test/"').replace(/\{\{ localization.country.iso_code \| json \}\}/, '"FR"');

test("theme snippet: inert while its URL is empty or an unreplaced token, active only for an https URL", () => {
  const raw = snippet("sidecart-checkout.liquid");
  assert.match(raw, /assign sidecart_pay_url = '\{\{PAY_URL\}\}'/);
  assert.match(raw, /if sidecart_pay_url contains 'https:\/\/'/);
  assert.ok(!renderCheckoutSnippet("https://pay.test/").includes("{{PAY_URL}}"));
  assert.match(renderCheckoutSnippet(""), /assign sidecart_pay_url = ''/);
  new Function(jsOf(raw));
});

test("theme snippet: first visit kept, last visit updated, in-app browser, vs parameter read by the payment page", async () => {
  const js = jsOf(renderCheckoutSnippet("https://pay.test/"));
  const run = (store, loc, referrer, ua, extra = {}) => {
    const seen = { href: null };
    const g = {
      window: {}, navigator: { userAgent: ua },
      localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
      sessionStorage: { getItem: () => null, setItem() {} },
      location: { ...loc, search: loc.search || "", assign: (u) => { seen.href = u; } },
      document: { referrer, cookie: "", addEventListener() {}, querySelectorAll: () => [], documentElement: {} },
      addEventListener() {}, MutationObserver: class { observe() {} }, URL, URLSearchParams, setTimeout: (f) => f(), fetch: async () => ({ ok: true, json: async () => ({ items: [{ variant_id: 111, quantity: 1 }] }) }), ...extra,
    };
    g.window = g; g.location.href = "https://shop.example.com" + g.location.pathname + g.location.search;
    new Function(...Object.keys(g), js)(...Object.values(g));
    return { g, seen };
  };
  const store = {};
  run(store, { pathname: "/products/item", search: "?utm_source=test&utm_content=testcode" }, "https://l.example.net/", "Mozilla Instagram 1");
  const first = JSON.parse(store.sidecart_first);
  assert.equal(first.utm_source, "test"); assert.equal(first.utm_content, "testcode"); assert.equal(first.referrer, "https://l.example.net/"); assert.ok(first.at);
  const lastBefore = store.sidecart_last;
  run(store, { pathname: "/cart" }, "https://shop.example.com/products/item", "Mozilla"); // internal navigation: nothing moves
  assert.equal(store.sidecart_first, JSON.stringify(first)); assert.equal(store.sidecart_last, lastBefore);
  run(store, { pathname: "/", search: "?utm_source=tiktok&ttclid=T1" }, "https://www.tiktok.example/", "Mozilla"); // new arrival: last changes
  assert.equal(store.sidecart_first, JSON.stringify(first));
  assert.equal(JSON.parse(store.sidecart_last).utm_source, "tiktok"); assert.equal(JSON.parse(store.sidecart_last).ttclid, "T1");
  const click = { target: { closest: () => ({ disabled: false, setAttribute() {}, removeAttribute() {} }) }, preventDefault() {}, stopImmediatePropagation() {} };
  let handler;
  const r = run(store, { pathname: "/cart" }, "", "Mozilla/5.0 (iPhone) Instagram 300 FBAV/1", { document: { referrer: "", cookie: "", addEventListener: (t, f) => { if (t === "click") handler = f; }, querySelectorAll: () => [], documentElement: {} } });
  handler(click);
  await new Promise((res) => setTimeout(res, 20));
  const u = new URL(r.seen.href);
  const vs = JSON.parse(u.searchParams.get("vs"));
  assert.equal(vs.first.utm_content, "testcode"); assert.equal(vs.last.utm_source, "tiktok"); assert.equal(vs.inapp, "instagram"); assert.match(vs.ua, /FBAV/);
  assert.equal(u.searchParams.get("cart"), "111:1");
  assert.equal(u.searchParams.get("country"), "FR");
  const page = await (await world().get("/")).text();
  assert.match(page, /q\.get\("vs"\)/); assert.match(page, /JSON\.stringify\(\{ cart, utm, src,/);
});
