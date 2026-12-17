// `sidecart test-buy`: opens a 15-minute window in which ONE test payment charges the Whop minimum (the order is created and tagged
// sidecart-test). `sidecart test-buy --refund` refunds the last test payment through the Whop API and checks Shopify recorded it.
// The token only goes to KV (hashed by the Worker on use) and into the preview link; the Worker alone decides what it is worth.
import { randomBytes, createHash } from "node:crypto";
import { CliError } from "./context.js";
import { resolveState, writeState } from "./state.js";
import { wr } from "./wrangler.js";
import { whopClient, apiErrorText, scopeHint } from "./whop.js";
import { getToken, shopifyClient } from "./shopify.js";
import { readWorkerConstants } from "./setup.js";

export const TTL_SECONDS = 900;
// Must match worker/src/testbuy.js.
export const tokenHash = (token) => createHash("sha256").update("sidecart-test-buy:" + token).digest("hex");
const numericId = (gid) => String(gid).split("/").pop();

export async function testBuy(ctx) {
  const st = await resolveState(ctx);
  return ctx.flags.refund ? refundLast(ctx, st) : openWindow(ctx, st);
}

async function openWindow(ctx, st) {
  if (!st.kvId) throw new CliError("No KV namespace in the saved setup: run `sidecart setup` first.");
  if (!st.themeId) throw new CliError("No theme was installed by setup: the test link needs the snippet on a theme.", { hint: "Run `sidecart setup --theme <unpublished theme id>` first." });
  const token = randomBytes(24).toString("hex");
  const exp = ctx.clock.now().getTime() + TTL_SECONDS * 1000;
  const r = await wr(ctx, ["kv", "key", "put", "testbuy:" + tokenHash(token), JSON.stringify({ exp }), "--namespace-id", st.kvId, "--ttl", String(TTL_SECONDS), "--remote"]);
  if (r.code !== 0) throw new CliError("Could not write the test token to KV.", { hint: ctx.redact((r.stderr || r.stdout || "").slice(-400)) });
  const base = String(st.shopUrl || "https://" + st.shop).replace(/\/+$/, "");
  const link = `${base}/?preview_theme_id=${numericId(st.themeId)}&sidecart_tb=${token}`;
  ctx.say("Test purchase armed for 15 minutes, one payment.");
  ctx.say("Open this link, add a product to the cart, click Checkout and pay by card; the charge is the Whop minimum (1.00 in the currency), not the cart total:");
  ctx.say("  " + link);
  ctx.say("The order is created in Shopify tagged sidecart-test. Afterwards: `sidecart test-buy --refund`.");
  ctx.say("Apple Pay on an iPhone: type your email in the Email field BEFORE tapping the Apple Pay button.");
  if (ctx.flags.json) ctx.io.out(JSON.stringify({ ok: true, link, expiresAt: new Date(exp).toISOString() }, null, 2));
  return 0;
}

async function refundLast(ctx, st) {
  const key = ctx.env.WHOP_API_KEY;
  if (!key) throw new CliError("Set WHOP_API_KEY (the key needs the Payments: manage right to refund).");
  ctx.addSecret(key);
  const consts = await readWorkerConstants(ctx);
  const whop = whopClient(ctx, { mode: st.mode, apiKey: key, versionDate: consts.whopVersion });
  const company = ctx.flags["whop-company"] ?? ctx.env.WHOP_COMPANY_ID ?? st.companyId;
  if (!company) throw new CliError("Set WHOP_COMPANY_ID (the biz_... id) or run setup again.");
  const list = await whop.call("GET", `/payments?first=50&account_id=${encodeURIComponent(company)}`);
  if (!list.ok) { const h = scopeHint(list); throw new CliError(`Could not list the Whop payments (${apiErrorText(list)}).`, { hint: h || undefined }); }
  const tests = (list.json?.data ?? []).filter((p) => p?.metadata?.cko_test === "1" && p.status === "paid")
    .sort((a, b) => (Date.parse(b.created_at ?? "") || 0) - (Date.parse(a.created_at ?? "") || 0));
  if (!tests.length) throw new CliError("No paid test payment found (a payment made through `sidecart test-buy` that is not refunded yet).");
  const pay = tests[0];
  const ref = await whop.call("POST", `/payments/${encodeURIComponent(pay.id)}/refund`, {}, { "Idempotency-Key": "sidecart-refund-" + pay.id });
  if (!ref.ok) { const h = scopeHint(ref); throw new CliError(`Whop refused the refund (${apiErrorText(ref)}).`, { hint: h || "The API key needs the Payments: manage right (Whop > Developer > API keys)." }); }
  ctx.say(`Refunded ${pay.id} through Whop.`);

  const cid = ctx.env.SHOPIFY_CLIENT_ID, cs = ctx.env.SHOPIFY_CLIENT_SECRET;
  if (!cid || !cs) { ctx.warn("Set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET to check that Shopify recorded the refund."); return 0; }
  ctx.addSecret(cs);
  const tok = await getToken(ctx, { shop: st.shop, clientId: cid, clientSecret: cs });
  const sc = shopifyClient(ctx, { shop: st.shop, token: tok.token, version: consts.shopifyVersion });
  const Q = `query ($q: String!) { orders(first: 5, query: $q) { nodes { id name tags refunds { id note } } } }`;
  for (let n = 0; n < 10; n++) {
    const r = await sc.gql(Q, { q: `tag:'whop-${pay.id}'` });
    const order = (r.data?.orders?.nodes ?? []).find((o) => o.tags.includes("whop-" + pay.id));
    if (order?.refunds?.length) { ctx.say(`Shopify recorded the refund on order ${order.name}.`); st.lastTestRefund = { payment: pay.id, at: ctx.clock.now().toISOString() }; await writeState(ctx, st); return 0; }
    await ctx.clock.sleep(3000);
  }
  ctx.warn("The refund is done at Whop but Shopify does not show it yet: Whop's refund webhook may be late. Check the webhook delivery in Whop > Developer > Webhooks, then Shopify > Orders.");
  return 1;
}
