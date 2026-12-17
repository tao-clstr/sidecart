// Whop REST client (API v1). Test mode talks to the sandbox (its own keys, products and webhooks), live mode to production.
import { CliError } from "./context.js";

export const WHOP_EVENTS = ["payment.succeeded", "refund.created", "refund.updated"];

// Rights of the company API key ("Custom" mode in Whop > Developer > API keys) that the reference install ran with. Without the
// two Domain rights, POST /domains answers 403 "not authorized for the domain:read scope"; domain:manage alone is not enough.
export const WHOP_KEY_RIGHTS = [
  "Checkout configurations: read, create",
  "Developer settings: read",
  "Webhooks: manage",
  "Payments: read, manage (manage = refund, used by `sidecart test-buy --refund`), receive changes",
  "Plans (variants): read, create, update",
  "Products: read, create, update",
  "Refunds: receive changes",
  "Domain: read, manage (Apple Pay)",
];

export const WHOP_KEY_URL = (companyId) => `https://whop.com/dashboard/${companyId}/developer/`;

// Read-only calls that each need one right of the key. The write rights (create variants, checkout configurations, webhooks, products)
// cannot be read without side effects: they are named in the list shown before the key is created, in one go.
export const RIGHT_PROBES = (accountId) => [
  `/products?first=1&account_id=${encodeURIComponent(accountId)}`,
  `/payments?first=1&account_id=${encodeURIComponent(accountId)}`,
  `/webhooks?first=1&account_id=${encodeURIComponent(accountId)}`,
  `/domains?first=1&account_id=${encodeURIComponent(accountId)}`,
];

// Whop answers a missing right with: Company API key is not authorized for the <x:y> scope.
export function scopeHint(res) {
  const m = /not authorized for the ([\w:.-]+) scope/i.exec(JSON.stringify(res?.json ?? "") + " " + (res?.text ?? ""));
  if (!m) return "";
  return `The Whop API key lacks the ${m[1]} right. Whop dashboard > Developer > API keys > Edit the key > tick it > save (Whop emails a 6-digit code to confirm: that is the one human gesture). Rights the key needs: ${WHOP_KEY_RIGHTS.join("; ")}. A right saved just now can take a minute to apply.`;
}
export const whopBase = (mode) => (mode === "live" ? "https://api.whop.com/api/v1" : "https://sandbox-api.whop.com/api/v1");

export function whopClient(ctx, { mode, apiKey, versionDate }) {
  const call = async (method, path, json, extraHeaders) => {
    const res = await ctx.http.request({
      method, url: whopBase(mode) + path,
      headers: { authorization: "Bearer " + apiKey, ...(versionDate ? { "Api-Version-Date": versionDate } : {}), ...(extraHeaders || {}) },
      json,
    });
    return res;
  };
  return {
    call,
    // OpenAPI: GET /accounts/me (the account of an Account API key), else GET /accounts (the "companies" of a user token). /companies is the pre-rename name.
    async listCompanies() {
      const me = await call("GET", "/accounts/me");
      if (me.ok && me.json?.id) return [me.json];
      const r = await call("GET", "/accounts?first=20");
      return r.ok ? (r.json?.data ?? []) : [];
    },
    // OpenAPI: GET /products takes account_id (not company_id); without it the call searches the public marketplace.
    async listProducts(accountId) { if (!accountId) return []; const r = await call("GET", "/products?first=50&account_id=" + encodeURIComponent(accountId)); return r.ok ? (r.json?.data ?? []) : []; },
    // POST /products, only title is required. Body of the reference install: hidden, collects the shipping address, no welcome message.
    // The affiliate program of a new product is on by default; the two statuses below turn it off at creation (the same fields were
    // accepted by a later PATCH on another product).
    createProduct: ({ accountId, title, idempotencyKey }) => call("POST", "/products",
      { account_id: accountId, title, visibility: "hidden", collect_shipping_address: true, send_welcome_message: false, global_affiliate_status: "disabled", member_affiliate_status: "disabled" },
      idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
    // The reference install sent resource_id (the biz_ id) with the url, events, title and api_version_date; the answer carries webhook_secret.
    async createWebhook({ url, events = WHOP_EVENTS, apiVersionDate, title, resourceId }) {
      return call("POST", "/webhooks", { url, ...(resourceId ? { resource_id: resourceId } : {}), events, enabled: true, ...(apiVersionDate ? { api_version_date: apiVersionDate } : {}), ...(title ? { title } : {}) });
    },
    getWebhook: (id) => call("GET", "/webhooks/" + encodeURIComponent(id)),
    deleteWebhook: (id) => call("DELETE", "/webhooks/" + encodeURIComponent(id)),
    // Body of the reference install: account_id, domain, apple_pay: {}. A new domain starts "pending"; POST /domains/<id>/check asks Whop
    // to look at the Apple file again and is what moved it to "ready" (reading it alone does not).
    registerDomain: (domain, accountId) => call("POST", "/domains", { ...(accountId ? { account_id: accountId } : {}), domain, apple_pay: {} }),
    checkDomain: (id) => call("POST", "/domains/" + encodeURIComponent(id) + "/check"),
    findDomain: (domain, accountId) => call("GET", "/domains?domain=" + encodeURIComponent(domain) + (accountId ? "&account_id=" + encodeURIComponent(accountId) : "")),
    patchDomain: (id) => call("PATCH", "/domains/" + encodeURIComponent(id), { apple_pay: {} }),
    getDomain: (id) => call("GET", "/domains/" + encodeURIComponent(id)),
  };
}

export const webhookManualSteps = (mode, url) => [
  `Open the Whop ${mode === "live" ? "dashboard" : "sandbox dashboard (sandbox.whop.com)"} > Developer > Webhooks > Create webhook.`,
  `URL: ${url}`,
  `Events: ${WHOP_EVENTS.join(", ")}.`,
  "Copy the signing secret it shows (starts with ws_), then run:",
  "  npx wrangler secret put WHOP_WEBHOOK_SECRET --name <your worker name>",
];

export function apiErrorText(res) {
  const j = res.json;
  const msg = j?.error?.message || j?.message || (typeof j?.error === "string" ? j.error : "") || String(res.text || "").slice(0, 200);
  return `HTTP ${res.status}${msg ? ": " + msg : ""}`;
}

export function requireOk(res, what) {
  if (!res.ok) throw new CliError(`${what} failed (${apiErrorText(res)}).`);
  return res;
}
