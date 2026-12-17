// Configuration, limits and money helpers. Every deployment-specific value comes from wrangler vars and secrets (env), never from code.
export const WHOP_VERSION = "2026-11-23-3"; // Whop API version the code was written against; pin the webhook to the same one
export const SHOPIFY_VERSION = "2026-10";
export const DEFAULT_GATEWAY_NAME = "Whop"; // gateway name written on the Shopify transaction; free text, not a Shopify payment provider
export const MAX_QTY = 5; // per variant
export const MAX_UNITS = 10; // per cart
export const REPLAY_SECONDS = 300;
export const AMBIGUOUS_WAIT_MS = 120000; // wait before replaying an order creation whose outcome is unknown (Shopify search index lag)

const REQUIRED = ["WHOP_API_KEY", "WHOP_WEBHOOK_SECRET", "WHOP_COMPANY_ID", "WHOP_PRODUCT_ID", "SHOPIFY_STORE", "SHOPIFY_API_KEY", "SHOPIFY_API_SECRET", "DEFAULT_CURRENCY"];

export const blank = (v) => v === undefined || v === null || String(v).trim() === "";

const CURRENCY_RE = /^[A-Z]{3}$/;
const STORE_RE = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)*\.myshopify\.com$/i;

// "US:USD,GB:GBP" -> Map { US => USD, GB => GBP }; null if any entry is malformed. Empty is a valid, empty map.
export function parseMarkets(v) {
  const out = new Map();
  if (blank(v)) return out;
  for (const part of String(v).split(",")) {
    const m = /^\s*([A-Za-z]{2})\s*:\s*([A-Za-z]{3})\s*$/.exec(part);
    if (!m) return null;
    out.set(m[1].toUpperCase(), m[2].toUpperCase());
  }
  return out;
}

export const defaultCurrency = (env) => String(env.DEFAULT_CURRENCY ?? "").trim().toUpperCase();
export const gatewayName = (env) => (blank(env.GATEWAY_NAME) ? DEFAULT_GATEWAY_NAME : String(env.GATEWAY_NAME).trim().slice(0, 40));
export const brandName = (env) => String(env.BRAND_NAME ?? "").trim().slice(0, 60);

// Currency the buyer is charged in: the market currency of the buyer's country, else the shop currency (Whop adaptive pricing converts).
export function currencyFor(env, country) {
  return parseMarkets(env.MARKET_CURRENCIES)?.get(String(country ?? "").toUpperCase()) || defaultCurrency(env);
}
// A market country whose currency differs from the shop's: Shopify is asked for the local price in that country.
export const marketCountry = (env, country) => {
  const c = String(country ?? "").toUpperCase();
  return parseMarkets(env.MARKET_CURRENCIES)?.has(c) ? c : "US";
};

// Missing or invalid names. In test mode only the shipping cost may stay empty (counted as 0).
export function problems(env) {
  const out = REQUIRED.filter((k) => blank(env[k]));
  if (!out.includes("DEFAULT_CURRENCY") && !CURRENCY_RE.test(defaultCurrency(env))) out.push("DEFAULT_CURRENCY");
  if (!out.includes("SHOPIFY_STORE") && !STORE_RE.test(String(env.SHOPIFY_STORE).trim())) out.push("SHOPIFY_STORE");
  if (env.MODE !== "test" && env.MODE !== "live") out.push("MODE");
  if (parseMarkets(env.MARKET_CURRENCIES) === null) out.push("MARKET_CURRENCIES");
  if (blank(env.SHIPPING_CENTS)) { if (env.MODE === "live") out.push("SHIPPING_CENTS"); }
  else if (!/^\d{1,6}$/.test(String(env.SHIPPING_CENTS).trim())) out.push("SHIPPING_CENTS"); // whole number of minor units: "490" = 4.90 EUR, "500" = 500 JPY
  return out;
}
// SHIPPING_CENTS is in minor units of DEFAULT_CURRENCY (name kept for compatibility: cents for EUR, whole yen for JPY, fils for KWD).
// In a market currency with another exponent the same major amount is kept (no FX), e.g. 490 EUR cents -> 4.90 USD -> 490 USD cents.
export const shippingCents = (env) => (blank(env.SHIPPING_CENTS) ? 0 : Number(env.SHIPPING_CENTS));
export function shippingMinor(env, currency = defaultCurrency(env)) {
  const base = defaultCurrency(env), n = shippingCents(env);
  return currency === base ? n : Math.round(n * 10 ** (exponent(currency) - exponent(base)));
}
export const isLive = (env) => env.MODE === "live";
export const whopApi = (env) => (isLive(env) ? "https://api.whop.com/api/v1" : "https://sandbox-api.whop.com/api/v1");

// Allowed Shopify products: empty or "*" means every active product; otherwise a comma list of product ids.
export function allowedProducts(env) {
  const raw = String(env.SHOPIFY_PRODUCT_ID ?? "").trim();
  if (!raw || raw === "*") return null;
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean).map((s) => "gid://shopify/Product/" + s.replace(/^gid:\/\/shopify\/Product\//, "")));
}

// ISO 4217 minor-unit exponents: 0 and 3 decimals listed, every other currency has 2.
const ZERO = "JPY KRW VND CLP ISK UGX PYG RWF XAF XOF XPF DJF GNF KMF VUV".split(" ");
const THREE = "BHD KWD OMR JOD TND".split(" ");
export const exponent = (currency) => { const c = String(currency ?? "").toUpperCase(); return ZERO.includes(c) ? 0 : THREE.includes(c) ? 3 : 2; };
// Whop refuses paid variants under 1.00 (major units): 1 unit, i.e. 100 cents, 1000 fils, 1 yen.
export const minCharge = (currency) => 10 ** exponent(currency);

// Decimal string in major units -> integer minor units ("124.00" EUR -> 12400, "5000.0" JPY -> 5000, "12.500" KWD -> 12500);
// null when it is not an exact amount in that currency (more non-zero decimals than the currency has). Default exponent 2.
export function toMinor(v, currency) {
  const e = exponent(currency);
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(String(v ?? "").trim());
  if (!m) return null;
  const frac = m[2] || "";
  if (/[^0]/.test(frac.slice(e))) return null;
  return Number(m[1]) * 10 ** e + (e ? Number(frac.slice(0, e).padEnd(e, "0")) : 0);
}
// minor units -> decimal string in major units, as Shopify and Whop read it ("12400" EUR -> "124.00", 5000 JPY -> "5000")
export const fromMinor = (n, currency) => (n / 10 ** exponent(currency)).toFixed(exponent(currency));
// Compatibility names: without a currency they are the 2-decimal conversions the code started with.
export const toCents = toMinor;
export const fromCents = fromMinor;
