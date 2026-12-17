// Optional Meta Conversions API: a Purchase sent by the Worker once, when the order is created after a successful Whop payment.
// Off unless both META_PIXEL_ID and META_CAPI_TOKEN are set. Meta docs: POST graph.facebook.com/{version}/{pixel}/events; em, ph, fn,
// ln, ct, zp, country, external_id are SHA-256 hashed after normalisation; fbp, fbc, IP and user agent are sent as is.
// Deduplication with the browser pixel: same event_name and same event_id (here the Whop payment id).
// A failure never blocks the order: it is only logged.
import { fromMinor, toMinor } from "./config.js";
import { money } from "./whop.js";

export const GRAPH_VERSION = "v21.0";
const enc = new TextEncoder();

export async function sha256(v) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(v)));
  return [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Meta normalisation rules (customer information parameters)
export const norm = {
  em: (v) => String(v ?? "").trim().toLowerCase(),
  ph: (v) => String(v ?? "").replace(/\D/g, "").replace(/^0+/, ""), // digits, country code kept, no 00 or +
  name: (v) => String(v ?? "").trim().toLowerCase().replace(/[\s\p{P}\p{S}]/gu, ""),
  ct: (v) => String(v ?? "").trim().toLowerCase().replace(/[^\p{L}]/gu, ""),
  zp: (v, country) => {
    const z = String(v ?? "").trim().toLowerCase().replace(/[\s-]/g, "");
    return String(country || "").toUpperCase() === "US" ? z.slice(0, 5) : z;
  },
  country: (v) => (/^[a-z]{2}$/i.test(String(v ?? "").trim()) ? String(v).trim().toLowerCase() : ""),
  external: (v) => String(v ?? "").trim().toLowerCase(),
};

// fbp / fbc values received from the browser: Meta format only, nothing else.
export const cleanFb = (v) => (/^fb\.\d\.\d{10,13}\.[\w.-]{1,200}$/.test(String(v ?? "")) ? String(v) : "");

function splitName(full) {
  const parts = String(full ?? "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return {};
  return parts.length > 1 ? { fn: parts.slice(0, -1).join(" "), ln: parts.at(-1) } : { fn: parts[0] };
}

// user_data from the Whop payment (present fields only) and the browser context kept in the session.
export async function userData(payment, meta = {}) {
  const addr = payment.shipping_address || payment.billing_address || {};
  const user = payment.user || {};
  const email = payment.customer_email || payment.email || user.email || "";
  const phone = payment.customer_phone || addr.phone || payment.billing_address?.phone || payment.phone || user.phone || payment.member?.phone || ""; // customer_phone: the field the Payment object documents
  const names = splitName(addr.name || user.name);
  const country = norm.country(addr.country);
  const raw = {
    em: norm.em(email),
    ph: norm.ph(phone),
    fn: norm.name(names.fn),
    ln: norm.name(names.ln),
    ct: norm.ct(addr.city),
    zp: norm.zp(addr.postal_code, country),
    country,
    external_id: norm.external(user.id || payment.member?.id || email),
  };
  const out = {};
  for (const [k, v] of Object.entries(raw)) if (v) out[k] = [await sha256(v)];
  if (cleanFb(meta.fbp)) out.fbp = meta.fbp;
  if (cleanFb(meta.fbc)) out.fbc = meta.fbc;
  if (meta.ip) out.client_ip_address = String(meta.ip).slice(0, 64);
  if (meta.ua) out.client_user_agent = String(meta.ua).slice(0, 512);
  return out;
}

// Amount actually paid: in the session currency when present, else in the buyer's currency.
export function paidValue(payment, session) {
  const want = session.currency;
  const amounts = [money(payment.presentment_total, payment.presentment_currency), money(payment.total, payment.currency)]
    .map((m) => ({ currency: m.currency, cents: toMinor(m.raw, m.currency) })).filter((a) => a.currency && a.cents > 0);
  const hit = amounts.find((a) => a.currency === want) || amounts[0] || { currency: want, cents: session.total_cents };
  return { value: Number(fromMinor(hit.cents, hit.currency)), currency: hit.currency };
}

// event_source_url: the shop URL when it is an https URL, else omitted (the field is optional for website events).
const sourceUrl = (shopUrl) => (/^https:\/\//.test(shopUrl || "") ? String(shopUrl).replace(/\/?$/, "/") : undefined);

export async function purchaseEvent(session, payment, nowMs = Date.now(), shopUrl = "") {
  const paidAt = Date.parse(payment.paid_at || payment.created_at || "");
  const t = Number.isFinite(paidAt) && paidAt <= nowMs && nowMs - paidAt < 6 * 86400000 ? paidAt : nowMs;
  const { value, currency } = paidValue(payment, session);
  const lines = session.lines || [];
  const url = sourceUrl(shopUrl);
  return {
    event_name: "Purchase",
    event_time: Math.floor(t / 1000),
    event_id: payment.id,
    action_source: "website",
    ...(url ? { event_source_url: url } : {}),
    user_data: await userData(payment, session.meta),
    custom_data: {
      value, currency,
      content_type: "product",
      content_ids: lines.map((l) => String(l.variant_id)),
      contents: lines.map((l) => ({ id: String(l.variant_id), quantity: l.quantity, item_price: Number(fromMinor(l.unit_cents, session.currency)) })),
      num_items: lines.reduce((n, l) => n + l.quantity, 0),
      order_id: payment.id,
    },
  };
}

export const metaEnabled = (env) => /^\d{5,20}$/.test(String(env.META_PIXEL_ID || "").trim()) && String(env.META_CAPI_TOKEN || "").trim() !== "";

// CAPI send. Never throws: returns {ok, ...} and logs the failure (without the token).
export async function sendPurchase(env, session, payment) {
  try {
    if (!metaEnabled(env)) return { ok: false, skipped: "not_configured" };
    if (session.meta?.consent !== true) return { ok: false, skipped: "no_consent" };
    const body = { data: [await purchaseEvent(session, payment, Date.now(), env.SHOP_URL)], access_token: env.META_CAPI_TOKEN };
    if (env.META_TEST_EVENT_CODE) body.test_event_code = String(env.META_TEST_EVENT_CODE);
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${String(env.META_PIXEL_ID).trim()}/events`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { console.error("capi purchase", payment.id, res.status, String(j?.error?.message || "").slice(0, 200)); return { ok: false, status: res.status }; }
    return { ok: true, events_received: j.events_received, fbtrace_id: j.fbtrace_id };
  } catch (e) {
    console.error("capi purchase", payment?.id, String(e?.message || e).slice(0, 200));
    return { ok: false, error: "exception" };
  }
}
