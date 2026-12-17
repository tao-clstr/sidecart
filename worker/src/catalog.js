import { MAX_QTY, MAX_UNITS, allowedProducts, defaultCurrency, isLive, marketCountry, toMinor } from "./config.js";
import { gql } from "./shopify.js";

// [{variant_id, quantity}] -> merged lines; null if invalid. Every other field (price included) is ignored.
export function parseCart(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 24) return null;
  const qty = new Map();
  for (const l of raw) {
    const id = String(l?.variant_id ?? "");
    if (!/^\d{5,20}$/.test(id) || !Number.isInteger(l.quantity) || l.quantity < 1) return null;
    qty.set(id, (qty.get(id) || 0) + l.quantity);
  }
  const lines = [...qty].map(([variant_id, quantity]) => ({ variant_id, quantity }));
  if (lines.some((l) => l.quantity > MAX_QTY) || lines.reduce((n, l) => n + l.quantity, 0) > MAX_UNITS) return null;
  return lines;
}

const Q = `query Cart($ids: [ID!]!, $country: CountryCode!) {
  shop { currencyCode }
  automaticDiscountNodes(first: 20, query: "status:active") { nodes { automaticDiscount { __typename ... on DiscountAutomaticBasic { status minimumRequirement { ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity } } customerGets { value { ... on DiscountPercentage { percentage } } items { ... on DiscountProducts { products(first: 20) { nodes { id } } } } } } } } }
  nodes(ids: $ids) { ... on ProductVariant { id title sku price contextualPricing(context: { country: $country }) { price { amount currencyCode } } availableForSale inventoryItem { requiresShipping } image { url(transform: { maxWidth: 160 }) } product { id title status featuredMedia { preview { image { url(transform: { maxWidth: 160 }) } } } } } }
}`;

export class CartError extends Error {}

// Prices are read from Shopify. Allowed products: SHOPIFY_PRODUCT_ID (comma list); empty or "*" = every active product.
export async function priceCart(env, lines, currency = defaultCurrency(env), country = "") {
  const base = defaultCurrency(env);
  const d = await gql(env, Q, { ids: lines.map((l) => "gid://shopify/ProductVariant/" + l.variant_id), country: currency === base ? "US" : marketCountry(env, country) });
  if (d.shop.currencyCode !== base) throw new Error("unexpected shop currency");
  const allowed = allowedProducts(env);
  // Automatic "buy N" discounts: a percentage on given products with a quantity threshold. The best one applies, no stacking.
  const count = new Map();
  lines.forEach((l, i) => { const id = d.nodes[i]?.product?.id; if (id) count.set(id, (count.get(id) || 0) + l.quantity); });
  const off = (pid) => {
    let best = 0;
    for (const { automaticDiscount: a } of d.automaticDiscountNodes?.nodes || []) {
      if (a?.__typename !== "DiscountAutomaticBasic" || a.status !== "ACTIVE") continue;
      const ids = (a.customerGets?.items?.products?.nodes || []).map((p) => p.id);
      const pct = Number(a.customerGets?.value?.percentage), min = Number(a.minimumRequirement?.greaterThanOrEqualToQuantity);
      if (!ids.includes(pid) || !(pct > 0 && pct < 1) || !(min > 0)) continue;
      if (ids.reduce((n, id) => n + (count.get(id) || 0), 0) >= min) best = Math.max(best, pct);
    }
    return best;
  };
  return lines.map((l, i) => {
    const v = d.nodes[i];
    if (!v?.id || !v.product?.id || (allowed && !allowed.has(v.product.id))) throw new CartError("unknown_variant");
    // "*" opens the whole catalog: only active products. With an explicit list, drafts are allowed in test mode.
    if (!v.availableForSale || ((isLive(env) || !allowed) && v.product.status !== "ACTIVE")) throw new CartError("unavailable");
    const local = v.contextualPricing?.price;
    if (currency !== base && local?.currencyCode !== currency) throw new Error("local Shopify price missing");
    const minor = toMinor(currency === base ? v.price : local.amount, currency);
    if (!minor) throw new Error("unreadable Shopify price");
    return { ...l, title: v.product.title, variant: v.title, sku: v.sku || null, requires_shipping: v.inventoryItem?.requiresShipping !== false, unit_cents: Math.round(minor * (1 - off(v.product.id))), image: v.image?.url || v.product.featuredMedia?.preview?.image?.url || null };
  });
}
