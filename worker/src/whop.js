// Whop, server side: a hidden one-time plan (variant) at the recomputed amount, then a checkout configuration.
import { REPLAY_SECONDS, WHOP_VERSION, defaultCurrency, exponent, fromMinor, whopApi } from "./config.js";

export async function whop(env, method, path, body) {
  const res = await fetch(whopApi(env) + path, {
    method,
    headers: { authorization: "Bearer " + env.WHOP_API_KEY, "Api-Version-Date": WHOP_VERSION, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("whop " + path.split("/")[1] + " " + res.status);
  return j;
}

const pmc = { enabled: ["card", "apple_pay", "google_pay"], disabled: [], include_platform_defaults: false };

// minor: amount in minor units of `currency` (cents, whole yen, fils). Whop reads initial_price in major units, as a decimal number.
export async function planForCents(env, minor, currency = defaultCurrency(env)) {
  const key = ["plan:v1", env.MODE, env.WHOP_PRODUCT_ID, currency, minor].join(":");
  const known = await env.PLANS.get(key);
  if (known) return known;
  const v = await whop(env, "POST", "/variants", {
    account_id: env.WHOP_COMPANY_ID,
    product_id: env.WHOP_PRODUCT_ID,
    title: "Order " + fromMinor(minor, currency) + " " + currency,
    billing_type: "one_time",
    currency: currency.toLowerCase(),
    initial_price: Number(fromMinor(minor, currency)),
    adaptive_pricing_enabled: currency === defaultCurrency(env),
    override_tax_type: "inclusive",
    visibility: "hidden",
    unlimited_stock: true,
    allow_multiple_quantity: false,
    metadata: { cko: "1", minor: String(minor) },
  });
  await env.PLANS.put(key, v.id);
  return v.id;
}

export async function createConfig(env, planId, metadata, redirectUrl) {
  const c = await whop(env, "POST", "/checkout_configurations", {
    account_id: env.WHOP_COMPANY_ID, variant_id: planId, metadata, redirect_url: redirectUrl, payment_method_configuration: pmc,
  });
  return c.id;
}

const enc = new TextEncoder();
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Standard Webhooks as documented by Whop: HMAC-SHA256 of "id.timestamp.body", key = the whole ws_... string.
export async function verifyWebhook(secret, headers, raw, nowMs = Date.now()) {
  const id = headers.get("webhook-id"), ts = headers.get("webhook-timestamp"), sigs = headers.get("webhook-signature");
  if (!secret || !id || !/^\d{9,11}$/.test(ts || "") || !sigs) return false;
  if (Math.abs(nowMs / 1000 - Number(ts)) > REPLAY_SECONDS) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const head = enc.encode(id + "." + ts + ".");
  const msg = new Uint8Array(head.length + raw.length);
  msg.set(head); msg.set(raw, head.length);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const want = btoa(String.fromCharCode(...mac));
  let ok = false;
  for (const s of sigs.split(" ")) if (s.startsWith("v1,") && sameBytes(s.slice(3), want)) ok = true;
  return ok;
}

// {raw, currency} from a Money object or from a number with its currency
export function money(v, currency) {
  if (v && typeof v === "object") return { raw: v.amount, currency: String(v.currency || "").toUpperCase() };
  const cur = String(currency || "").toUpperCase();
  return { raw: typeof v === "number" ? v.toFixed(exponent(cur)) : v, currency: cur };
}
