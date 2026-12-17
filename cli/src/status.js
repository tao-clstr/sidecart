// `sidecart status`: reads the local state and asks the live services. Needs no secret for the Worker check; the others are skipped without keys.
import { resolveState } from "./state.js";
import { whopClient } from "./whop.js";
import { getToken, shopifyClient, listThemes, readThemeFiles } from "./shopify.js";
import { readWorkerConstants } from "./setup.js";
import { LAYOUT, hasRender } from "./theme.js";

export async function status(ctx) {
  const st = await resolveState(ctx);
  const consts = await readWorkerConstants(ctx);
  const rows = [];
  const add = (name, state, detail) => rows.push({ check: name, state, detail });

  // Worker
  try {
    const r = await ctx.http.request({ method: "GET", url: st.workerUrl.replace(/\/+$/, "") + "/api/health" });
    add("worker health", r.ok && r.json?.ok ? "ok" : "fail", r.ok && r.json?.ok ? `mode ${r.json.mode}` : "HTTP " + r.status);
  } catch (e) { add("worker health", "fail", String(e.message || e).slice(0, 80)); }
  if (st.payUrl && st.payUrl !== st.workerUrl + "/") {
    try { const r = await ctx.http.request({ method: "GET", url: st.payUrl.replace(/\/+$/, "") + "/api/health" }); add("payment page", r.ok && r.json?.ok ? "ok" : "fail", st.payUrl); }
    catch (e) { add("payment page", "fail", st.payUrl); }
  }

  // Whop
  const whopKey = ctx.env.WHOP_API_KEY;
  if (whopKey) ctx.addSecret(whopKey);
  const whop = whopKey ? whopClient(ctx, { mode: st.mode, apiKey: whopKey, versionDate: consts.whopVersion }) : null;
  if (!st.webhookId) add("whop webhook", st.webhookManual ? "manual" : "none", st.webhookManual ? "created by hand: check it in the Whop dashboard" : "not created");
  else if (!whop) add("whop webhook", "skipped", "set WHOP_API_KEY to check " + st.webhookId);
  else {
    const r = await whop.getWebhook(st.webhookId);
    if (!r.ok) add("whop webhook", "fail", `${st.webhookId}: HTTP ${r.status}`);
    else add("whop webhook", r.json?.enabled === false ? "disabled" : (r.json?.consecutive_failures ?? 0) > 0 ? "failing" : "ok", `${st.webhookId}, ${r.json?.consecutive_failures ?? 0} consecutive failures`);
  }
  if (st.appleDomainId) {
    if (!whop) add("apple pay", "skipped", "set WHOP_API_KEY to check " + st.appleDomain);
    else { const r = await whop.getDomain(st.appleDomainId); add("apple pay", r.json?.apple_pay?.state ?? "unknown", st.appleDomain); }
  } else add("apple pay", "none", "no domain registered");

  // Shopify theme
  const cid = ctx.env.SHOPIFY_CLIENT_ID, cs = ctx.env.SHOPIFY_CLIENT_SECRET;
  if (cs) ctx.addSecret(cs);
  if (!st.themeId) add("theme", st.themeManual ? "manual" : "none", st.themeManual ? "snippet to paste by hand" : "not installed");
  else if (!cid || !cs) add("theme", "skipped", `set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET to check ${st.themeName}`);
  else {
    try {
      const tok = await getToken(ctx, { shop: st.shop, clientId: cid, clientSecret: cs });
      const sc = shopifyClient(ctx, { shop: st.shop, token: tok.token, version: consts.shopifyVersion });
      const themes = await listThemes(sc);
      const t = themes.find((x) => x.id === st.themeId);
      const files = t ? await readThemeFiles(sc, st.themeId, [LAYOUT]) : new Map();
      add("theme", t && hasRender(files.get(LAYOUT) || "") ? "ok" : "fail", t ? `${t.name} (${t.role})${hasRender(files.get(LAYOUT) || "") ? ", render line present" : ", render line missing"}` : "theme not found");
    } catch (e) { add("theme", "fail", String(e.message || e).slice(0, 100)); }
  }

  const summary = { shop: st.shop, mode: st.mode, workerUrl: st.workerUrl, payUrl: st.payUrl ?? null, workerName: st.workerName, versions: st.versions ?? [], checks: rows };
  if (ctx.flags.json) { ctx.io.out(JSON.stringify(summary, null, 2)); return rows.some((r) => r.state === "fail") ? 1 : 0; }
  ctx.say(`Shop ${st.shop}, mode ${st.mode}, worker ${st.workerName}`);
  const w = Math.max(...rows.map((r) => r.check.length));
  for (const r of rows) ctx.say(`  ${r.check.padEnd(w)}  ${r.state.padEnd(8)}  ${r.detail}`);
  return rows.some((r) => r.state === "fail") ? 1 : 0;
}
