import { SHOPIFY_VERSION, defaultCurrency, fromMinor, gatewayName, isLive } from "./config.js";
import { sourceTags } from "./source.js";

// Error where we know nothing was written (ambiguous=false) or where the outcome is unknown (ambiguous=true).
export class ShopifyError extends Error {
  constructor(msg, ambiguous) { super(msg); this.ambiguous = ambiguous; }
}

// Client-credentials token (24 h): kept in isolate memory, never stored, renewed 5 minutes before expiry or on 401.
const tokens = new Map();
export const resetTokens = () => tokens.clear();

async function token(env) {
  const t = tokens.get(env.SHOPIFY_STORE);
  if (t && t.until > Date.now()) return t.value;
  let res, j;
  try {
    res = await fetch(`https://${env.SHOPIFY_STORE}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: env.SHOPIFY_API_KEY, client_secret: env.SHOPIFY_API_SECRET }),
      signal: AbortSignal.timeout(8000),
    });
    j = await res.json();
  } catch { throw new ShopifyError("shopify token unreachable", false); }
  if (!res.ok || !j.access_token) throw new ShopifyError("shopify token " + res.status, false);
  tokens.set(env.SHOPIFY_STORE, { value: j.access_token, until: Date.now() + (Number(j.expires_in || 0) - 300) * 1000 });
  return j.access_token;
}

export async function gql(env, query, variables, retried = false) {
  const value = await token(env);
  let res;
  try {
    res = await fetch(`https://${env.SHOPIFY_STORE}/admin/api/${SHOPIFY_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": value },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15000),
    });
  } catch { throw new ShopifyError("shopify unreachable", true); }
  if (res.status === 401 && !retried) {
    if (tokens.get(env.SHOPIFY_STORE)?.value === value) tokens.delete(env.SHOPIFY_STORE);
    return gql(env, query, variables, true);
  }
  if (!res.ok) throw new ShopifyError("shopify " + res.status, res.status >= 500);
  const j = await res.json().catch(() => { throw new ShopifyError("shopify unreadable response", true); });
  if (j.errors) {
    const codes = [j.errors].flat().map((e) => e?.extensions?.code || "");
    const safe = codes.every((c) => c === "THROTTLED" || c === "ACCESS_DENIED");
    throw new ShopifyError("shopify graphql " + codes.join(","), !safe);
  }
  if (!j.data) throw new ShopifyError("shopify without data", true);
  return j.data;
}

const bagIn = (currencyCode) => (minor) => ({ shopMoney: { amount: fromMinor(minor, currencyCode), currencyCode } });
const reject = (errs, what) => { if (errs?.length) throw new ShopifyError(what + " refused: " + errs.map((e) => (e.field || []).join(".") + " " + e.message).join("; ").slice(0, 300), false); };
export const orderTag = (paymentId) => "whop-" + paymentId;

export async function findOrder(env, paymentId) {
  const tag = orderTag(paymentId);
  const d = await gql(env, `query Find($q: String!) { orders(first: 5, query: $q) { nodes { id name tags } } }`, { q: `tag:'${tag}'` });
  return d.orders.nodes.find((o) => o.tags.includes(tag)) || null;
}

function address(a) {
  if (!a?.line1 || !a.city || !a.country) return null;
  const parts = String(a.name || "").trim().split(/\s+/);
  const out = { firstName: parts.length > 1 ? parts.slice(0, -1).join(" ") : "", lastName: parts.at(-1) || "", address1: a.line1, address2: a.line2 || "", city: a.city, zip: a.postal_code || "", countryCode: a.country };
  if (/^[A-Z0-9]{1,3}$/.test(a.state || "")) out.provinceCode = a.state;
  return out;
}

export async function createOrder(env, session, payment) {
  const ship = address(payment.shipping_address);
  const bill = address(payment.billing_address);
  const test = !isLive(env);
  const tags = ["whop", orderTag(payment.id)];
  tags.push(...sourceTags(session.source, session.utm));
  if (session.test_buy) tags.push("sidecart-test");
  if (!ship) tags.push("address-missing"); // money was taken: the order exists, the address is recovered by hand
  const currency = session.currency || defaultCurrency(env);
  const bag = bagIn(currency);
  const order = {
    currency,
    email: payment.customer_email || undefined,
    lineItems: session.lines.map((l) => ({ variantId: "gid://shopify/ProductVariant/" + l.variant_id, quantity: l.quantity, priceSet: bag(l.unit_cents), requiresShipping: l.requires_shipping !== false })),
    shippingLines: [{ title: session.test_buy ? "Sidecart test charge" : "Shipping", priceSet: bag(session.shipping_cents) }],
    taxesIncluded: true,
    financialStatus: "PAID",
    transactions: [{ kind: "SALE", status: "SUCCESS", gateway: gatewayName(env), amountSet: bag(session.total_cents), authorizationCode: payment.id, test }],
    sourceIdentifier: payment.id,
    tags,
    customAttributes: [{ key: "whop_payment_id", value: payment.id }, { key: "whop_session", value: session.sid }, ...Object.entries(session.utm).map(([key, value]) => ({ key, value })), ...Object.entries(session.source || {}).map(([key, value]) => ({ key, value }))],
    test,
  };
  if (ship) order.shippingAddress = ship;
  if (bill) order.billingAddress = bill;
  const d = await gql(env, `mutation Create($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
    orderCreate(order: $order, options: $options) { userErrors { field message } order { id name } }
  }`, { order, options: { inventoryBehaviour: "DECREMENT_IGNORING_POLICY", sendReceipt: false, sendFulfillmentReceipt: false } });
  reject(d.orderCreate.userErrors, "orderCreate");
  if (!d.orderCreate.order?.id) throw new ShopifyError("orderCreate without order", true);
  return d.orderCreate.order;
}

// Stable key per Whop refund (UUID derived from its id): the same key on every retry.
async function refundKey(id) {
  const h = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("cko-refund:" + id)))].slice(0, 16);
  h[6] = (h[6] & 15) | 0x50; h[8] = (h[8] & 63) | 128;
  const x = h.map((b) => b.toString(16).padStart(2, "0")).join("");
  return [x.slice(0, 8), x.slice(8, 12), x.slice(12, 16), x.slice(16, 20), x.slice(20)].join("-");
}

// Records a refund Whop already made. Refuses when the original transaction is not ours.
export async function recordRefund(env, orderId, refund, totalCents, currency = defaultCurrency(env)) {
  const d = await gql(env, `query Order($id: ID!) { order(id: $id) {
    id refunds(first: 100) { id note } transactions(first: 20) { id kind status gateway }
    lineItems(first: 50) { nodes { id quantity } } } }`, { id: orderId });
  if (!d.order) throw new ShopifyError("order not found", false);
  const note = "Whop " + refund.id;
  const done = d.order.refunds.find((r) => r.note === note);
  if (done) return done;
  const gateway = gatewayName(env);
  const sale = d.order.transactions.find((t) => t.kind === "SALE" && t.status === "SUCCESS");
  if (!sale || sale.gateway !== gateway) throw new ShopifyError("no " + gateway + " transaction, refund not recorded", false);
  const full = refund.cents === totalCents && !d.order.refunds.length;
  const input = {
    orderId, note, notify: false, ...(currency === defaultCurrency(env) ? {} : { currency }),
    transactions: [{ orderId, parentId: sale.id, kind: "REFUND", gateway, amount: fromMinor(refund.cents, currency) }],
    ...(full
      ? { refundLineItems: d.order.lineItems.nodes.map((l) => ({ lineItemId: l.id, quantity: l.quantity, restockType: "NO_RESTOCK" })), shipping: { fullRefund: true } }
      : { discrepancyReason: "OTHER" }),
  };
  const r = await gql(env, `mutation Refund($input: RefundInput!, $key: String!) {
    refundCreate(input: $input) @idempotent(key: $key) { userErrors { field message } refund { id } }
  }`, { input, key: await refundKey(refund.id) });
  reject(r.refundCreate.userErrors, "refundCreate");
  if (!r.refundCreate.refund?.id) throw new ShopifyError("refundCreate without refund", true);
  return r.refundCreate.refund;
}
