// Nothing from any private shop, person, domain or id may remain in the generic product files.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("../../", import.meta.url).pathname;
// Structural checks only: no real id, shop domain, pixel id or local path may sit in the generic product files.
const SAFE_SHOPS = /^(x|my-shop|example|shop|your-shop|store)\.myshopify\.com$/i;
const SAFE_NUMBER = /^(1234567890123456|0+)$/;

function files(dir) {
  return readdirSync(dir).flatMap((n) => {
    if (n === "node_modules" || n === ".git" || n === ".wrangler") return [];
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

test("no real id, shop domain, pixel id or local path in worker/, relay/, theme/, cli/, test/", () => {
  const scanned = ["worker", "relay", "theme", "cli", "test"].flatMap((d) => files(join(root, d)));
  assert.ok(scanned.length >= 15);
  for (const f of scanned) {
    const t = readFileSync(f, "utf8");
    assert.ok(!/\b(?:biz|prod|plan|acct)_[A-Za-z0-9]{10,}/.test(t), f + " has a real-looking Whop id");
    for (const shop of t.match(/[A-Za-z0-9][A-Za-z0-9-]*\.myshopify\.com/g) || []) assert.ok(SAFE_SHOPS.test(shop), f + " names a real shop");
    for (const n of t.match(/\b\d{15,16}\b/g) || []) assert.ok(SAFE_NUMBER.test(n), f + " has a long numeric id");
    assert.ok(!/\/Users\/|\/home\/[a-z]|C:\\Users/.test(t), f + " has a local path");
  }
});

test("the worker source has no hardcoded id, domain, EUR or foreign-language text", () => {
  for (const f of files(join(root, "worker/src"))) {
    const t = readFileSync(f, "utf8").replace(/NEAR_USD = [^\n]*/, "");
    assert.ok(!/\bbiz_[A-Za-z0-9]{6,}/.test(t) && !/\bprod_[A-Za-z0-9]{6,}/.test(t), f);
    assert.ok(!/\.myshopify\.com/.test(t.replace(/STORE_RE[^\n]*/, "")), f + " names a shop");
    assert.ok(!/"EUR"|'EUR'/.test(t), f + " hardcodes EUR");
    assert.ok(!/[àâçéèêëîïôûùü]/i.test(t.replace(/\\p\{L\}|saint|Étienne/g, "")), f + " has non-English text");
  }
});
