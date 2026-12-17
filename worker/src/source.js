// Buyer source: first visit, last visit, browser. Read by the theme snippet, relayed by the payment page, kept in the session,
// written to the Whop metadata and to the Shopify order attributes.
// Whop metadata limits (measured): at most 50 keys, at most 500 characters per value.
const MAX = 255;
const KEYS = ["referrer", "landing", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid", "ttclid", "gclid"];
const AT = /^\d{4}-\d{2}-\d{2}T[\d:.]{5,16}Z$/;
const text = (v) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX) : "");

// Free input (JSON from the browser) -> flat object with fixed keys and short values. Everything else is dropped.
export function cleanSource(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const side of ["first", "last"]) {
    const s = raw[side];
    if (!s || typeof s !== "object") continue;
    for (const k of KEYS) { const v = text(s[k]); if (v) out[side + "_" + k] = v; }
    if (side === "first" && AT.test(String(s.at || ""))) out.first_visit_at = s.at;
  }
  const ua = text(raw.ua);
  if (ua) out.user_agent = ua;
  out.in_app_browser = ["instagram", "facebook", "tiktok"].includes(raw.inapp) ? raw.inapp : "no";
  return out;
}

const slug = (v) => String(v ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

// Shopify tags: src-<source> and clip-<content code>. First visit first, then last visit, then the UTM of the current visit.
export function sourceTags(source = {}, utm = {}) {
  const tags = [];
  const src = slug(source.first_utm_source || source.last_utm_source || utm.utm_source);
  const clip = slug(source.first_utm_content || source.last_utm_content || utm.utm_content);
  if (src) tags.push("src-" + src);
  if (clip) tags.push("clip-" + clip);
  return tags;
}
