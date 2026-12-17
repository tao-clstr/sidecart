// Emptying the shop cart after a confirmed payment: /return and the checkout page link back with sidecart_paid=1,
// the theme snippet clears the cart (once, only on that exact value, never on /cart).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { world } from "../support/world.mjs";

const liquid = readFileSync(new URL("../../theme/snippets/sidecart-checkout.liquid", import.meta.url), "utf8");
const snippetJs = /<script>([\s\S]*?)<\/script>/.exec(liquid)[1].replace("{{ sidecart_pay_url | json }}", '"https://pay.example.com/"').replace("{{ localization.country.iso_code | json }}", '"US"');

// Minimal browser: only what the snippet touches. Returns the traces.
function browser(url, { clearOk = true } = {}) {
  const u = new URL(url);
  const t = { fetches: [], reloads: 0, events: [], replaced: [] };
  const location = { get search() { return u.search; }, get pathname() { return u.pathname; }, get hash() { return u.hash; }, get href() { return u.href; }, assign() {}, reload() { t.reloads++; } };
  const history = { replaceState(_s, _t, next) { t.replaced.push(next); const n = new URL(next, u); u.pathname = n.pathname; u.search = n.search; u.hash = n.hash; } };
  const store = () => ({ getItem: () => null, setItem() {} });
  const doc = { referrer: "", cookie: "", addEventListener() {}, querySelectorAll: () => [], documentElement: {}, dispatchEvent: (e) => { t.events.push(e.type); return true; } };
  const ctx = { location, history, document: doc, navigator: { userAgent: "x" }, localStorage: store(), sessionStorage: store(), URL, URLSearchParams, CustomEvent: class { constructor(type) { this.type = type; } }, MutationObserver: class { observe() {} }, setTimeout, addEventListener() {}, Shopify: { routes: { root: "/" } },
    fetch: (path, init) => { t.fetches.push([path, init?.method || "GET"]); return Promise.resolve({ ok: clearOk, json: async () => ({}) }); } };
  ctx.window = ctx;
  vm.createContext(ctx);
  t.run = async () => { vm.runInContext(snippetJs, ctx); await new Promise((r) => setTimeout(r, 5)); return t; };
  t.url = () => u.pathname + u.search + u.hash;
  return t;
}

test("return page: Continue shopping link with sidecart_paid=1 and redirect, only after status=succeeded", async () => {
  const w = world({ SHOP_URL: "https://shop.example.com/" });
  const t = await (await w.get("/return")).text();
  assert.match(t, /<p id="continue" hidden><a href="https:\/\/shop\.example\.com\/\?sidecart_paid=1">Continue shopping<\/a><\/p>/);
  // the link is revealed and the redirect scheduled inside the succeeded branch only
  const script = /<script>([\s\S]*?)<\/script>/.exec(t.slice(t.indexOf('id="continue"')))[1];
  const branch = /if \(s === "succeeded"\) \{([\s\S]*?)\n\}/.exec(script)[1];
  assert.match(branch, /k\.hidden = false/); assert.match(branch, /location\.assign\(k\.querySelector\("a"\)\.href\)/);
  assert.ok(!/location\.assign/.test(script.replace(branch, "")));
  const nohref = await (await world({ SHOP_URL: "" }).get("/return")).text();
  assert.ok(!nohref.includes("sidecart_paid")); // no shop URL: no link, no redirect
  assert.ok(!(await (await world({ SHOP_URL: "http://insecure.test" }).get("/return")).text()).includes("sidecart_paid"));
  // checkout page: same link, revealed by onComplete on a real payment
  const c = await (await w.get("/")).text();
  assert.match(c, /id="continue" hidden/); assert.match(c, /c\.result === "payment"[\s\S]*?k\.hidden = false/);
});

test("theme snippet text: exact value 1, /cart excluded, POST cart/clear.js, parameter removed first", () => {
  assert.match(liquid, /get\('sidecart_paid'\) === '1'/);
  assert.match(liquid, /cart\\\/\?\$\/\.test\(location\.pathname\)/);
  assert.match(liquid, /root \+ 'cart\/clear\.js', \{ method: 'POST'/);
  assert.ok(liquid.indexOf("history.replaceState") < liquid.indexOf("cart/clear.js"));
  assert.match(liquid, /cart:refresh/);
});

test("theme snippet runs: sidecart_paid=1 clears the cart once, keeps other parameters, refreshes", async () => {
  const b = browser("https://shop.example.com/collections/all?utm_source=ig&sidecart_paid=1#x");
  await b.run();
  assert.deepEqual(b.fetches, [["/cart/clear.js", "POST"]]);
  assert.equal(b.url(), "/collections/all?utm_source=ig#x");
  assert.deepEqual([b.events, b.reloads], [["cart:refresh"], 1]);
  const again = browser("https://shop.example.com" + b.url()); // the reload: parameter gone
  await again.run();
  assert.deepEqual([again.fetches, again.reloads], [[], 0]);
});

test("theme snippet: nothing without the parameter, with another value, on /cart, and no reload when clearing fails", async () => {
  for (const url of ["https://shop.example.com/", "https://shop.example.com/?sidecart_paid=0", "https://shop.example.com/?sidecart_paid=true", "https://shop.example.com/?sidecart_paid=11", "https://shop.example.com/?sidecart_paid=", "https://shop.example.com/cart?sidecart_paid=1", "https://shop.example.com/cart/?sidecart_paid=1"]) {
    const b = browser(url); await b.run();
    assert.deepEqual([b.fetches.length, b.reloads, b.replaced.length], [0, 0, 0], url);
  }
  const bad = browser("https://shop.example.com/?sidecart_paid=1", { clearOk: false }); await bad.run();
  assert.deepEqual([bad.fetches.length, bad.reloads, bad.url()], [1, 0, "/"]);
});
