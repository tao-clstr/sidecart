// Test purchase: a short-lived, single-purpose token, written to KV by `sidecart test-buy`, lets ONE kind of session charge the Whop
// minimum instead of the cart total. Without a valid token nothing changes: the price always comes from Shopify. The token is verified
// here, on the server; the browser only carries it.
import { minCharge } from "./config.js";
import { call } from "./state.js";

export const TOKEN_RE = /^[a-f0-9]{48}$/;
export const TEST_TAG = "sidecart-test";
export const kvKey = (hash) => "testbuy:" + hash;

export async function hashToken(token) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("sidecart-test-buy:" + token));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// -> { ok: true, hash } or { ok: false }. Valid = well formed, present in KV, not past its own expiry, not burnt.
export async function checkToken(env, token) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return { ok: false };
  const hash = await hashToken(token);
  const raw = await env.PLANS.get(kvKey(hash));
  if (!raw) return { ok: false };
  let rec; try { rec = JSON.parse(raw); } catch { return { ok: false }; }
  if (!(Number(rec?.exp) > Date.now())) return { ok: false }; // KV may keep a key a little after its ttl: the record carries its own expiry
  const { burnt } = await call(env, "testbuy:" + hash, "/tb_check", {});
  return burnt ? { ok: false } : { ok: true, hash };
}

// After the payment webhook: the token can never be used again.
export async function burnToken(env, hash) {
  await call(env, "testbuy:" + hash, "/tb_burn", {});
  await env.PLANS.delete(kvKey(hash));
}

// The charge of a test session: the Whop minimum, carried by one shipping line; the products stay on the order at 0 so the stock moves.
export function testCart(lines, currency) {
  const charge = minCharge(currency);
  return { lines: lines.map((l) => ({ ...l, unit_cents: 0 })), shipping_cents: charge, total_cents: charge };
}
