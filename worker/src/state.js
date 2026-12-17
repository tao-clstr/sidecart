import { AMBIGUOUS_WAIT_MS, defaultCurrency, toMinor } from "./config.js";
import { ShopifyError, createOrder, findOrder, recordRefund } from "./shopify.js";
import { money } from "./whop.js";

// One object per session ("session:<sid>") and one per Whop payment ("pay:<id>"). Everything goes through a queue:
// two webhooks for the same payment can never run at the same time.
export class CheckoutState {
  constructor(state, env) { this.storage = state.storage; this.env = env; this.tail = Promise.resolve(); }

  fetch(req) {
    const run = this.tail.then(async () => {
      const b = await req.json();
      const path = new URL(req.url).pathname;
      if (path === "/save") { await this.storage.put("session", b); return { status: 200 }; }
      if (path === "/load") return { status: 200, session: (await this.storage.get("session")) || null };
      if (path === "/tb_check") return { status: 200, burnt: Boolean(await this.storage.get("burnt")) };
      if (path === "/tb_burn") { await this.storage.put("burnt", Date.now()); return { status: 200 }; }
      if (path === "/paid") return this.once(b.webhook_id, () => this.paid(b));
      if (path === "/refund") return this.once(b.webhook_id, () => this.refund(b));
      return { status: 404 };
    }).catch((e) => {
      console.error("state", String(e.message || e).slice(0, 300));
      return { status: e instanceof ShopifyError ? 503 : 500, result: "retry" };
    });
    this.tail = run;
    return run.then((r) => Response.json(r));
  }

  async once(webhookId, fn) {
    const key = "wh:" + webhookId;
    if (await this.storage.get(key)) return { status: 200, result: "duplicate" };
    const r = await fn();
    if (r.status === 200) await this.storage.put(key, Date.now());
    return r;
  }

  async paid({ payment, session }) {
    const known = await this.storage.get("order");
    if (known?.id) return { status: 200, result: "already", order: known.id };

    const amounts = paidAmounts(payment);
    const ok = payment.status === "paid" && payment.variant_id === session.plan && rightAmount(this.env, session, amounts, payment);
    if (!ok) {
      await this.storage.put("anomaly", { at: Date.now(), payment: payment.id, sid: session.sid });
      console.error("payment anomaly", payment.id, "session", session.sid);
      return { status: 422, result: "mismatch" };
    }

    if (known?.attempt) { // attempt with unknown outcome: let Shopify index, then search before creating again
      if (Date.now() - known.attempt < AMBIGUOUS_WAIT_MS) return { status: 503, result: "wait" };
      const found = await findOrder(this.env, payment.id);
      if (found) return this.saved(found, session, amounts);
    }
    await this.storage.put("order", { attempt: Date.now() }); // written BEFORE the call: a hard stop stays an unknown outcome
    let order;
    try { order = await createOrder(this.env, session, payment); }
    catch (e) {
      if (e instanceof ShopifyError && !e.ambiguous) await this.storage.delete("order"); // nothing was written, immediate retry allowed
      throw e;
    }
    return this.saved(order, session, amounts);
  }

  async saved(order, session, amounts) {
    await this.storage.put("order", { id: order.id, name: order.name, total_cents: session.total_cents, currency: session.currency || defaultCurrency(this.env), amounts });
    await this.storage.delete("anomaly");
    return { status: 200, result: "created", order: order.id };
  }

  async refund({ refund, ours }) {
    const key = "refund:" + refund.id;
    if (await this.storage.get(key)) return { status: 200, result: "already" };
    const order = await this.storage.get("order");
    if (!order?.id) {
      if (await this.storage.get("anomaly")) return { status: 200, result: "no_order" };
      if (ours === null && !order) return { status: 409, result: "need_lookup" }; // non-200: the webhook-id is not consumed
      return ours || order ? { status: 409, result: "order_pending" } : { status: 200, result: "ignored" };
    }
    // Refund in the buyer's or settlement currency: scaled pro rata into the order currency.
    const currency = order.currency || defaultCurrency(this.env);
    const base = refund.currency === currency ? order.total_cents : order.amounts?.find((a) => a.currency === refund.currency)?.cents;
    if (!base || !(refund.cents > 0) || refund.cents > base) {
      console.error("refund anomaly", refund.id);
      return { status: 422, result: "mismatch" };
    }
    const cents = Math.max(1, Math.round(order.total_cents * refund.cents / base));
    const r = await recordRefund(this.env, order.id, { id: refund.id, cents }, order.total_cents, currency);
    await this.storage.put(key, r.id);
    return { status: 200, result: "refunded" };
  }
}

// Payment amounts by currency: the buyer's first, then the settlement currency.
function paidAmounts(p) {
  return [money(p.presentment_total, p.presentment_currency), money(p.total, p.currency)].map((m) => ({ currency: m.currency, cents: toMinor(m.raw, m.currency) })).filter((a) => a.currency && a.cents > 0);
}

// Any amount in the session currency must be exact. With none (adaptive pricing: the buyer paid in another currency), only the
// shop currency can be converted: a wide band through usd_total when the shop currency is close to the dollar, otherwise a positive
// usd_total (the plan id already pins the exact amount that was charged).
const NEAR_USD = new Set(["USD", "EUR", "GBP", "CHF"]);
function rightAmount(env, session, amounts, p) {
  const currency = session.currency || defaultCurrency(env);
  const same = amounts.filter((a) => a.currency === currency);
  if (same.length) return same.every((a) => a.cents === session.total_cents);
  if (currency !== defaultCurrency(env) || !amounts.length) return false;
  const usd = toMinor(money(p.usd_total, "USD").raw, "USD");
  if (!NEAR_USD.has(currency)) return usd > 0;
  return usd >= session.total_cents * 0.9 && usd <= session.total_cents * 1.5;
}

export async function call(env, name, path, body) {
  const stub = env.STATE.get(env.STATE.idFromName(name));
  const res = await stub.fetch(new Request("https://state" + path, { method: "POST", body: JSON.stringify(body) }));
  return res.json();
}
