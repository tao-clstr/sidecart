import { brandName, currencyFor, exponent, isLive, minCharge, problems, shippingMinor, toMinor } from "./config.js";
import { CartError, parseCart, priceCart } from "./catalog.js";
import { createConfig, money, planForCents, verifyWebhook, whop } from "./whop.js";
import { CheckoutState, call } from "./state.js";
import { applePayResponse } from "./apple-pay.js";
import { checkoutPage, returnPage } from "./page.js";
import { cleanFb, sendPurchase } from "./meta.js";
import { cleanSource } from "./source.js";
import { burnToken, checkToken, testCart } from "./testbuy.js";

export { CheckoutState };

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const html = (s) => new Response(s, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" } });
const clean = (s) => String(s ?? "").replace(/[^\p{L}\p{N} _|\-.,:/]/gu, " ").slice(0, 100).trim();
const UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
const pageCfg = (env) => ({ brand: brandName(env), shopUrl: env.SHOP_URL, pixelId: env.META_PIXEL_ID });

// Shop origins allowed to call /api/session from the browser (CORS).
const isShop = (env, origin) => String(env.SHOP_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean).includes(origin);
function cors(env, req, res) {
  const origin = req.headers.get("origin");
  if (origin && isShop(env, origin)) { res.headers.set("access-control-allow-origin", origin); res.headers.set("access-control-allow-headers", "content-type"); res.headers.set("vary", "origin"); }
  return res;
}

async function session(req, env, url) {
  const origin = req.headers.get("origin");
  if (origin && origin !== url.origin && !isShop(env, origin)) return json({ error: "origin" }, 403);
  const text = await req.text();
  if (text.length > 20000) return json({ error: "too_big" }, 413);
  let b;
  try { b = JSON.parse(text); } catch { return json({ error: "bad_json" }, 400); }
  const cart = parseCart(b?.cart);
  if (!cart) return json({ error: "bad_cart" }, 400);

  const country = String(b.country ?? "").toUpperCase();
  const currency = currencyFor(env, country);
  let lines = await priceCart(env, cart, currency, country);
  let shipping_cents = shippingMinor(env, currency); // all *_cents fields are minor units of `currency`
  let total_cents = lines.reduce((n, l) => n + l.unit_cents * l.quantity, shipping_cents);
  // Test purchase: only with a valid server-side token. A token that is present but not valid is an error, never a silent full-price session.
  let test = null;
  if (b.tb !== undefined && b.tb !== null && b.tb !== "") {
    const t = await checkToken(env, b.tb);
    if (!t.ok) return json({ error: "test_token" }, 403);
    test = { hash: t.hash, real_total_cents: total_cents };
    const c = testCart(lines, currency);
    lines = c.lines; shipping_cents = c.shipping_cents; total_cents = c.total_cents;
  }
  if (total_cents < minCharge(currency)) throw new CartError("amount_too_small"); // Whop charges at least 1.00 per paid variant
  const utm = {};
  for (const k of UTM) { const v = clean(b.utm?.[k]); if (v) utm[k] = v; }

  // Meta context at session creation, used later for the CAPI Purchase. consent = marketing consent read by the shop (mk=1).
  const meta = { consent: b.mk === "1" || b.mk === 1 || b.mk === true, fbp: cleanFb(b.fbp), fbc: cleanFb(b.fbc), ip: req.headers.get("cf-connecting-ip") || "", ua: (req.headers.get("user-agent") || "").slice(0, 512), ic: /^[\w.-]{1,80}$/.test(String(b.eid ?? "")) ? String(b.eid) : "" };

  const source = cleanSource(b.src);

  const sid = crypto.randomUUID();
  const plan = await planForCents(env, total_cents, currency);
  // saved before the Whop configuration exists: the webhook cannot arrive before it
  await call(env, "session:" + sid, "/save", { sid, plan, currency, lines, shipping_cents, total_cents, utm, source, meta, created_at: Date.now(), ...(test ? { test_buy: true, tb: test.hash, real_total_cents: test.real_total_cents } : {}) });
  const metadata = { cko_sid: sid, cart: cart.map((l) => l.variant_id + ":" + l.quantity).join(","), total_cents: String(total_cents), ...utm, ...source, ...(test ? { cko_test: "1" } : {}) };
  const returnUrl = url.origin + "/return";
  const checkoutConfiguration = await createConfig(env, plan, metadata, returnUrl);
  return json({
    checkoutConfiguration, returnUrl, currency, exponent: exponent(currency), total_cents, shipping_cents, environment: isLive(env) ? "production" : "sandbox",
    lines: lines.map(({ variant_id, title, variant, quantity, unit_cents, image }) => ({ variant_id, title, variant: variant === "Default Title" ? "" : variant, quantity, unit_cents, image })),
  });
}

async function webhook(req, env, ctx) {
  const raw = new Uint8Array(await req.arrayBuffer()); // raw body: any JSON read before this would change the bytes
  if (!(await verifyWebhook(env.WHOP_WEBHOOK_SECRET, req.headers, raw))) return json({ error: "signature" }, 401);
  let e;
  try { e = JSON.parse(new TextDecoder().decode(raw)); } catch { return json({ error: "bad_json" }, 400); }
  const d = e.data || {};
  const webhook_id = req.headers.get("webhook-id");
  const account = e.account_id ?? e.company_id ?? d.account_id;
  if (account !== env.WHOP_COMPANY_ID || (d.account_id && d.account_id !== env.WHOP_COMPANY_ID)) return json({ error: "account" }, 403);

  if (e.type === "payment.succeeded") {
    const sid = d.metadata?.cko_sid;
    if (!sid) return json({ result: "ignored" }); // another sale of the same Whop account
    if (!/^pay_\w{1,36}$/.test(d.id || "")) return json({ error: "payment_id" }, 400);
    const { session } = await call(env, "session:" + sid, "/load", {});
    if (!session) return json({ error: "unknown_session" }, 422);
    const r = await call(env, "pay:" + d.id, "/paid", { webhook_id, payment: d, session });
    // "created" happens once per payment: CAPI Purchase only then, without holding back the answer to Whop
    if (session.test_buy && (r.result === "created" || r.result === "already")) await burnToken(env, session.tb); // single use
    if (r.result === "created" && !session.test_buy) { // a test purchase is not a sale: no Purchase event to Meta
      const job = sendPurchase(env, session, d);
      if (ctx?.waitUntil) ctx.waitUntil(job); else await job;
    }
    return json({ result: r.result }, r.status);
  }

  if (e.type === "refund.created" || e.type === "refund.updated") {
    if (d.status !== "succeeded") return json({ result: "not_final" });
    const paymentId = d.payment?.id ?? d.payment_id;
    if (!paymentId || !d.id) return json({ error: "refund_shape" }, 400);
    // webhook shape: number + currency; current API shape: Money object, amount actually moved in original_amount
    const m = money(d.original_amount ?? d.amount, d.currency);
    const refund = { id: d.id, cents: toMinor(m.raw, m.currency), currency: m.currency };
    const meta = d.payment?.metadata;
    let ours = meta ? Boolean(meta.cko_sid) : null;
    let r = await call(env, "pay:" + paymentId, "/refund", { webhook_id, refund, ours });
    if (r.result === "need_lookup") {
      const p = await whop(env, "GET", "/payments/" + encodeURIComponent(paymentId));
      ours = Boolean(p.metadata?.cko_sid);
      if (!ours) return json({ result: "ignored" });
      return json({ result: "order_pending" }, 409);
    }
    return json({ result: r.result }, r.status);
  }
  return json({ result: "ignored" });
}

export default {
  async fetch(req, env, ctx) {
    const missing = problems(env);
    if (missing.length) { console.error("incomplete configuration:", missing.join(", ")); return json({ error: "not_configured" }, 503); }
    const url = new URL(req.url);
    const route = req.method + " " + url.pathname;
    try {
      if (route === "GET /") return html(checkoutPage(pageCfg(env)));
      if (route === "GET /return") return html(returnPage(pageCfg(env)));
      if (route === "GET /.well-known/apple-developer-merchantid-domain-association") return await applePayResponse(env);
      if (route === "GET /api/health") return json({ ok: true, mode: env.MODE });
      if (route === "OPTIONS /api/session") return cors(env, req, new Response(null, { status: 204 }));
      if (route === "POST /api/session") return cors(env, req, await session(req, env, url));
      if (route === "POST /webhooks/whop") {
        const p = webhook(req, env, ctx);
        ctx?.waitUntil?.(p.catch(() => {})); // Whop cuts the call at about 5 s: the work in progress still finishes
        return await p;
      }
      return json({ error: "not_found" }, 404);
    } catch (err) {
      if (err instanceof CartError) return cors(env, req, json({ error: err.message }, 400));
      console.error(route, String(err.message || err).slice(0, 300));
      return cors(env, req, json({ error: "server" }, 500));
    }
  },
};
