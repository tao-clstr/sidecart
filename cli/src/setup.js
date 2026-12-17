// `sidecart setup`: Cloudflare Worker + KV, optional Pages relay, Whop webhook, Apple Pay domain, Shopify theme snippet.
import path from "node:path";
import { exponent } from "../../worker/src/config.js";
import { CliError, resolveInput } from "./context.js";
import { wr, wrOk, parseKvId, parseKvListId, parseWorkersDevUrl, parsePagesUrl, parseVersionIds, renderTemplate, addCustomDomainRoute } from "./wrangler.js";
import { whopClient, WHOP_EVENTS, webhookManualSteps, apiErrorText, scopeHint, WHOP_KEY_RIGHTS, WHOP_KEY_URL, RIGHT_PROBES } from "./whop.js";
import { getToken, shopifyClient, shopInfo, marketNames, listThemes, STORE_RE, SHOPIFY_SCOPES } from "./shopify.js";
import { chooseTheme, installTheme, themeFilesToInstall, writeManualFallback } from "./themeinstall.js";
import { readState, writeState, shopSlug } from "./state.js";

const MARKETS_RE = /^\s*[A-Za-z]{2}\s*:\s*[A-Za-z]{3}\s*(,\s*[A-Za-z]{2}\s*:\s*[A-Za-z]{3}\s*)*$/;

export async function readWorkerConstants(ctx) {
  const src = (await ctx.fs.readFile(path.join(ctx.pkgRoot, "worker", "src", "config.js"))) || "";
  const pick = (name, fallback) => new RegExp(`${name}\\s*=\\s*"([^"]+)"`).exec(src)?.[1] ?? fallback;
  return { whopVersion: pick("WHOP_VERSION", null), shopifyVersion: pick("SHOPIFY_VERSION", "2026-10") };
}

const normShop = (s) => String(s).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
const toMinor = (v, currency) => String(Math.round(Number(v) * 10 ** exponent(currency)));

// ---- inputs, no side effect ---------------------------------------------------------------------------------------------------
async function collectInputs(ctx) {
  const f = ctx.flags;
  const mode = f.mode === undefined ? "live" : f.mode;
  if (mode !== "test" && mode !== "live") throw new CliError('--mode must be "test" or "live".');
  const missing = [];
  const whopKeyQ = mode === "live" ? "Whop API key (live, from your Whop developer settings):" : "Whop SANDBOX API key (from sandbox.whop.com, Developer):";
  const i = {
    mode,
    whopKey: await resolveInput(ctx, { env: "WHOP_API_KEY", question: whopKeyQ, secret: true, missing }),
    shop: await resolveInput(ctx, { flag: "shop", env: "SHOPIFY_STORE", question: "Shopify store domain (my-shop.myshopify.com):", missing, validate: (v) => STORE_RE.test(normShop(v)) }),
    clientId: await resolveInput(ctx, { env: "SHOPIFY_CLIENT_ID", question: "Shopify app client id (Dev Dashboard > your app > Settings):", missing }),
    clientSecret: await resolveInput(ctx, { env: "SHOPIFY_CLIENT_SECRET", question: "Shopify app client secret:", secret: true, missing }),
  };
  let shipping = f.shipping ?? ctx.env.SHIPPING;
  if ((shipping === undefined || shipping === "") && mode === "live") {
    if (ctx.interactive) shipping = await ctx.prompt.ask('Shipping cost charged at checkout, in shop currency (e.g. 5.00, or 0 for free):');
    else missing.push("SHIPPING (or --shipping), required in live mode, 0 means free");
  }
  if (missing.length) {
    throw new CliError("Missing required input for a non-interactive run:\n  - " + missing.join("\n  - "), {
      hint: "Set these environment variables (or pass the flags), or run in a terminal without --yes to be asked.",
    });
  }
  i.shop = normShop(i.shop);
  if (!STORE_RE.test(i.shop)) throw new CliError(`"${i.shop}" is not a .myshopify.com domain.`);
  if (shipping !== undefined && shipping !== "" && !/^\d+(\.\d{1,3})?$/.test(String(shipping))) throw new CliError("--shipping must be an amount like 5 or 5.00.");
  i.shippingAmount = shipping === undefined || shipping === "" ? "" : String(shipping);
  i.markets = f.markets ?? ctx.env.MARKETS ?? "";
  if (i.markets && !MARKETS_RE.test(i.markets)) throw new CliError('--markets must look like "US:USD,GB:GBP".');
  i.currency = f.currency ? String(f.currency).toUpperCase() : undefined;
  i.companyId = f["whop-company"] ?? ctx.env.WHOP_COMPANY_ID;
  i.productId = f["whop-product"] ?? ctx.env.WHOP_PRODUCT_ID;
  i.products = f.products ?? ctx.env.SHOPIFY_PRODUCT_ID ?? "";
  i.shopUrl = f["shop-url"] ?? ctx.env.SHOP_URL;
  i.brand = f["brand-name"] ?? ctx.env.BRAND_NAME;
  i.gateway = f["gateway-name"] ?? ctx.env.GATEWAY_NAME ?? "Whop";
  i.workerName = String(f["worker-name"] ?? `sidecart-${shopSlug(i.shop)}`).slice(0, 63);
  i.payDomain = f["pay-domain"];
  i.applePay = f["apple-pay"];
  i.metaPixel = f["meta-pixel"] ?? ctx.env.META_PIXEL_ID ?? "";
  i.metaToken = f["meta-token"] ?? ctx.env.META_CAPI_TOKEN ?? "";
  i.metaTestCode = f["meta-test-code"] ?? ctx.env.META_TEST_EVENT_CODE ?? "";
  if (i.metaPixel && !/^\d{5,}$/.test(String(i.metaPixel))) throw new CliError("--meta-pixel must be the numeric pixel id.");
  if (i.metaToken) ctx.addSecret(i.metaToken);
  if (i.metaToken && !i.metaPixel) ctx.warn("A Meta token was given without a pixel id: the Conversions API stays off.");
  if (i.payDomain && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(i.payDomain)) throw new CliError("--pay-domain must be a host name such as pay.example.com.");
  return i;
}

// ---- steps ---------------------------------------------------------------------------------------------------------------------
async function prerequisites(ctx) {
  ctx.step(0, "Prerequisites");
  const major = Number(String(ctx.nodeVersion || process.versions.node).split(".")[0]);
  if (major < 20) throw new CliError(`Node 20 or newer is required (found ${ctx.nodeVersion || process.versions.node}).`);
  ctx.say(`Node ${ctx.nodeVersion || process.versions.node}: ok`);
  const v = await wr(ctx, ["--version"]);
  if (v.code !== 0) throw new CliError("Could not run wrangler through npx.", { hint: "Check that npm can download packages (network, proxy) or set SIDECART_WRANGLER to an installed wrangler binary." });
  ctx.say("wrangler: " + (v.stdout.trim().split("\n").pop() || "ok"));
}

async function cloudflareLogin(ctx) {
  ctx.step(1, "Cloudflare login");
  let r = await wr(ctx, ["whoami", "--json"]);
  if (r.code === 0) { ctx.say("Cloudflare: logged in" + accountNote(r.stdout)); return; }
  if (ctx.env.CLOUDFLARE_API_TOKEN) throw new CliError("CLOUDFLARE_API_TOKEN is set but wrangler could not authenticate with it.", { hint: "Check the token (permissions: Workers Scripts Edit, Workers KV Storage Edit, Cloudflare Pages Edit, Account Settings Read)." });
  if (!ctx.interactive) throw new CliError("Not logged in to Cloudflare.", { hint: "Set CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID if the token sees several accounts), or run `npx wrangler login` once in a terminal." });
  ctx.human("A browser window opens: log in to Cloudflare and click Allow.");
  await wr(ctx, ["login"], { inherit: true });
  r = await wr(ctx, ["whoami", "--json"]);
  if (r.code !== 0) throw new CliError("Cloudflare login did not complete.");
  ctx.say("Cloudflare: logged in" + accountNote(r.stdout));
}

// The Worker, the KV and the Pages relay land in the account wrangler is logged in to. A browser logged in to another Cloudflare account
// cannot see them (the reference install lost time on exactly this): name the account so the human can compare.
export function cloudflareAccounts(out) {
  try {
    const j = JSON.parse(out);
    const list = j?.accounts ?? j?.result?.accounts ?? [];
    return Array.isArray(list) ? list.filter((a) => a?.id).map((a) => ({ id: String(a.id), name: String(a.name || "") })) : [];
  } catch { return []; }
}
function accountNote(out) {
  const a = cloudflareAccounts(out);
  if (!a.length) return ".";
  return ` (account ${a.map((x) => x.name || x.id).join(", ")}). Anything you open in the Cloudflare dashboard later must be this same account.`;
}

// Creates the hidden product once (POST /products), after a confirmation: a question when interactive, --yes otherwise.
async function createHiddenProduct(ctx, client, i) {
  const manual = (why) => {
    ctx.human(`${why} Create the hidden product once in Whop: Dashboard > Products > Create product, title it for example "Store checkout", set its visibility to hidden, and turn on the collection of the shipping address.`);
    return ctx.interactive ? ctx.prompt.ask("Product id (prod_...):") : "";
  };
  let go = ctx.flags.yes === true;
  if (ctx.interactive) go = await ctx.prompt.confirm('Create a hidden Whop product "Store checkout" that collects the shipping address now?', true);
  let id = "";
  if (go) {
    const r = await client.createProduct({ accountId: i.companyId, title: "Store checkout", idempotencyKey: "sidecart-product-" + ctx.clock.now().getTime() });
    id = r.json?.id || "";
    if (r.ok && id) ctx.say(`Created the hidden Whop product ${id} (shipping address collected).`);
    else { ctx.warn(`Could not create the product through the API (${apiErrorText(r)}).`); const h = scopeHint(r); if (h) ctx.human(h); id = await manual("Creating it by API did not work."); }
  } else id = await manual("No product was given.");
  if (!id) throw new CliError("Whop product id missing.", { hint: "Pass --yes to let setup create the hidden product, or create it (address collection on) and set WHOP_PRODUCT_ID (or --whop-product) to its prod_... id." });
  return id;
}

async function whopStep(ctx, i, consts) {
  ctx.step(2, "Whop");
  ctx.say(`Whop API key rights (tick all of them once, in a "Custom" key; ${WHOP_KEY_URL(i.companyId || "<biz_...>")}):`);
  WHOP_KEY_RIGHTS.forEach((l) => ctx.say("  - " + l));
  if (i.mode === "test") ctx.say("Test mode talks to the Whop sandbox (sandbox.whop.com): its keys, products and webhooks are separate from production.");
  const client = whopClient(ctx, { mode: i.mode, apiKey: i.whopKey, versionDate: consts.whopVersion });
  if (i.mode === "test") ctx.warn("--mode test (Whop sandbox) is not verified in real use; the reference install used the live key.");
  if (!i.companyId) {
    const list = await client.listCompanies();
    if (list.length === 1) { i.companyId = list[0].id; ctx.say("Whop company: " + i.companyId); }
    else if (list.length > 1 && ctx.interactive) i.companyId = list[await ctx.prompt.choose("Which Whop company?", list.map((c) => `${c.id} ${c.title || c.name || ""}`))].id;
  }
  if (!i.companyId && ctx.interactive) i.companyId = await ctx.prompt.ask("Whop company id (biz_...):");
  if (!i.companyId) throw new CliError("Whop company id not found.", { hint: "Set WHOP_COMPANY_ID (or --whop-company) to your biz_... id. It is in the address of the Whop dashboard (whop.com/dashboard/biz_.../). A custom API key without the account-read right cannot look it up itself." });
  await checkKeyRights(ctx, client, i);
  let known = [];
  if (!i.productId) {
    known = await client.listProducts(i.companyId);
    if (known.length === 1 && !ctx.interactive) i.productId = known[0].id;
    else if (known.length >= 1 && ctx.interactive) {
      const labels = known.map((p) => `${p.id} ${p.title || ""}`).concat(["None of these: create the hidden product for me"]);
      const k = await ctx.prompt.choose("Which Whop product receives the checkout plans?", labels);
      if (k < known.length) i.productId = known[k].id;
    }
  }
  if (!i.productId) i.productId = await createHiddenProduct(ctx, client, i);
  const picked = known.find((p) => p.id === i.productId);
  if (picked && picked.collect_shipping_address === false) ctx.human(`Product ${picked.id} does not collect a shipping address: turn it on (Whop dashboard > Products > ${picked.title || picked.id} > Edit), otherwise orders arrive in Shopify without an address.`);
  ctx.say(`Whop: company ${i.companyId}, product ${i.productId}.`);
  return client;
}

// Whop emails a code at every key change, so the key is made once with every right. Read calls prove the read rights now, before anything
// is deployed; the write rights are covered by the list shown with the link.
async function checkKeyRights(ctx, client, i) {
  const missing = [];
  for (const path of RIGHT_PROBES(i.companyId)) {
    const r = await client.call("GET", path);
    if (r.status === 403) { const h = scopeHint(r); if (h) missing.push(h); }
  }
  if (!missing.length) { ctx.say("Whop key: the read rights are in place."); return; }
  ctx.human("The Whop key does not have every right. Make ONE key with all of them (Whop emails a code at each key change):");
  ctx.say(`      ${WHOP_KEY_URL(i.companyId)}  > API keys > Create, mode "Custom", tick:`);
  WHOP_KEY_RIGHTS.forEach((l) => ctx.say("        - " + l));
  throw new CliError("The Whop API key lacks rights.", { hint: missing[0] });
}

async function shopifyStep(ctx, i, consts) {
  ctx.step(3, "Shopify");
  ctx.human(`The app must come from the Dev Dashboard of the organization that owns ${i.shop}, with these scopes released and installed: ${SHOPIFY_SCOPES.join(", ")}.`);
  const tok = await getToken(ctx, { shop: i.shop, clientId: i.clientId, clientSecret: i.clientSecret });
  if (tok.missingScopes.length) ctx.warn("The installed app lacks scopes: " + tok.missingScopes.join(", ") + ". Release a new version with them and approve it in the store admin.");
  const sc = shopifyClient(ctx, { shop: i.shop, token: tok.token, version: consts.shopifyVersion });
  const info = await shopInfo(sc);
  ctx.say(`Shop: ${info.name}, currency ${info.currencyCode}.`);
  if (i.currency && i.currency !== info.currencyCode) throw new CliError(`--currency ${i.currency} does not match the shop currency ${info.currencyCode}.`, { hint: "The default currency must be the shop currency; use --markets for other currencies." });
  i.currency = info.currencyCode;
  const markets = await marketNames(sc);
  if (markets) ctx.say(`Markets (${markets.length}): ${markets.join(", ") || "none"}${i.markets ? "" : ". Only the shop currency is used; pass --markets \"US:USD\" to charge other countries in their currency."}`);
  else ctx.warn("Could not read the markets (scope read_markets?).");
  ctx.say("If add to cart says \"sold out\" outside your home country, it is not this tool: each market's shipping option needs a shipping origin location (Shopify admin > Settings > Shipping and delivery / Markets), and the zone must cover the country.");
  i.shopUrl = String(i.shopUrl || info.primaryDomain?.url || "https://" + i.shop).replace(/\/+$/, "");
  i.brand = i.brand || info.name;
  let theme = null;
  if (!ctx.flags["no-theme"]) {
    const themes = await listThemes(sc);
    theme = await chooseTheme(ctx, themes, sc);
  }
  return { sc, theme };
}

async function deployWorker(ctx, i, st, consts, tmp) {
  ctx.step(4, "Cloudflare Worker and KV");
  const kvName = `${i.workerName}-PLANS`;
  if (!st.kvId) {
    let r = await wr(ctx, ["kv", "namespace", "create", kvName], { cwd: tmp });
    let id = r.code === 0 ? parseKvId(r.stdout + "\n" + r.stderr) : null;
    if (!id) {
      const l = await wr(ctx, ["kv", "namespace", "list"], { cwd: tmp });
      id = parseKvListId(l.stdout, kvName);
    }
    if (!id) throw new CliError("Could not read the id of the KV namespace from wrangler's output.", { hint: ctx.redact((r.stdout + r.stderr).slice(-500)) });
    st.kvId = id; st.kvName = kvName;
    await writeState(ctx, st);
  }
  ctx.say(`KV namespace ${st.kvName}: ${st.kvId}`);

  const tpl = await ctx.fs.readFile(path.join(ctx.pkgRoot, "worker", "wrangler.template.toml"));
  if (!tpl) throw new CliError("worker/wrangler.template.toml is missing from the package.");
  const origins = [...new Set([i.shopUrl, "https://" + i.shop])].join(",");
  let config = renderTemplate(tpl, {
    WORKER_NAME: i.workerName, MODE: i.mode, WHOP_COMPANY_ID: i.companyId, WHOP_PRODUCT_ID: i.productId, SHOPIFY_STORE: i.shop,
    SHOPIFY_PRODUCT_ID: i.products, SHOP_URL: i.shopUrl, SHOP_ORIGINS: origins, SHIPPING_CENTS: i.shippingAmount === "" ? "" : toMinor(i.shippingAmount, i.currency), DEFAULT_CURRENCY: i.currency,
    MARKET_CURRENCIES: i.markets.replace(/\s+/g, ""), BRAND_NAME: i.brand, GATEWAY_NAME: i.gateway, APPLE_PAY_ASSOC: "",
    META_PIXEL_ID: i.metaPixel, META_TEST_EVENT_CODE: i.metaTestCode, KV_ID: st.kvId,
  });
  if (i.payDomain && i.zone === true) config = addCustomDomainRoute(config, i.payDomain);
  await ctx.fs.copyDir(path.join(ctx.pkgRoot, "worker", "src"), path.join(tmp, "src"));
  await ctx.fs.writeFile(path.join(tmp, "wrangler.toml"), config);

  const dep = await wrOk(ctx, ["deploy", "--name", i.workerName], { cwd: tmp }, "wrangler deploy");
  let workerUrl = parseWorkersDevUrl(dep.stdout + "\n" + dep.stderr);
  if (!workerUrl) {
    if (ctx.interactive) workerUrl = (await ctx.prompt.ask("Deployed. Paste the workers.dev URL printed above:")).replace(/\/+$/, "");
    else throw new CliError("Deployed, but the workers.dev URL could not be read from wrangler's output.", { hint: ctx.redact((dep.stdout + dep.stderr).slice(-400)) });
  }
  st.workerName = i.workerName; st.workerUrl = workerUrl; st.mode = i.mode; st.shopUrl = i.shopUrl; st.companyId = i.companyId;
  await writeState(ctx, st);
  ctx.say("Worker deployed: " + workerUrl);

  const secrets = { WHOP_API_KEY: i.whopKey, SHOPIFY_API_KEY: i.clientId, SHOPIFY_API_SECRET: i.clientSecret };
  if (i.metaToken && i.metaPixel) secrets.META_CAPI_TOKEN = i.metaToken;
  await wrOk(ctx, ["secret", "bulk", "--name", i.workerName], { cwd: tmp, input: JSON.stringify(secrets) }, "wrangler secret bulk");
  ctx.say(`Secrets set (${Object.keys(secrets).join(", ")}); values are never printed.`);
  await recordVersions(ctx, st, tmp);
  const h = await health(ctx, workerUrl, i.mode);
  if (!h.ok) ctx.warn(`${workerUrl}/api/health did not answer {"ok":true} (${h.detail}). The deploy may still be propagating: check it again in a minute.`);
  else ctx.say(`Health: ${workerUrl}/api/health -> ok, mode ${h.mode}`);
  return workerUrl;
}

export async function health(ctx, baseUrl, mode, tries = 5) {
  let detail = "no answer";
  for (let n = 0; n < tries; n++) {
    try {
      const r = await ctx.http.request({ method: "GET", url: baseUrl.replace(/\/+$/, "") + "/api/health" });
      if (r.ok && r.json?.ok === true) {
        if (mode && r.json.mode && r.json.mode !== mode) ctx.warn(`The Worker reports mode ${r.json.mode}, expected ${mode}.`);
        return { ok: true, mode: r.json.mode };
      }
      detail = "HTTP " + r.status;
    } catch (e) { detail = String(e.message || e).slice(0, 100); }
    if (n < tries - 1) await ctx.clock.sleep(3000);
  }
  return { ok: false, detail };
}

export async function recordVersions(ctx, st, cwd) {
  const r = await wr(ctx, ["versions", "list", "--name", st.workerName, "--json"], { cwd });
  const ids = r.code === 0 ? parseVersionIds(r.stdout) : [];
  if (ids.length) { st.versions = ids.slice(0, 10); await writeState(ctx, st); ctx.say("Worker versions (newest first): " + ids.slice(0, 3).join(", ")); }
  else ctx.warn("Could not list the Worker versions: rollback will ask wrangler again when needed.");
}

async function cloudflareToken(ctx, tmp) {
  if (ctx.env.CLOUDFLARE_API_TOKEN) return ctx.env.CLOUDFLARE_API_TOKEN;
  const r = await wr(ctx, ["auth", "token", "--json"], { cwd: tmp });
  try { const t = JSON.parse(r.stdout).token; if (t) { ctx.addSecret(t); return t; } } catch { /* ignore */ }
  return null;
}

// true: the host sits in a Cloudflare zone of this account; false: it does not; null: unknown.
export async function detectZone(ctx, host, tmp) {
  const forced = ctx.flags["cloudflare-zone"];
  if (forced === "yes" || forced === "no") return forced === "yes";
  const token = await cloudflareToken(ctx, tmp);
  if (!token) return null;
  const labels = host.split(".");
  for (let k = 1; k <= labels.length - 2; k++) {
    const cand = labels.slice(k).join(".");
    const r = await ctx.http.request({ method: "GET", url: "https://api.cloudflare.com/client/v4/zones?name=" + encodeURIComponent(cand), headers: { authorization: "Bearer " + token } });
    if (r.status === 401 || r.status === 403) return null;
    if (r.json?.success && (r.json.result || []).length) return true;
  }
  return false;
}

// Adds the custom domain to the Pages project through the Cloudflare API (done that way in the reference install: the domain turned
// active with its certificate). The DNS record itself needs DNS-edit rights that wrangler's login does not carry, so it stays a human step.
export async function attachPagesDomain(ctx, { tmp, project, domain }) {
  if (ctx.dryRun) { ctx.say(`(dry run) would add ${domain} to the Pages project ${project} through the Cloudflare API.`); return false; }
  const token = await cloudflareToken(ctx, tmp);
  let accountId = ctx.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) {
    const w = await wr(ctx, ["whoami", "--json"], { cwd: tmp });
    const a = w.code === 0 ? cloudflareAccounts(w.stdout) : [];
    if (a.length === 1) accountId = a[0].id;
  }
  if (!token || !accountId) return false;
  const r = await ctx.http.request({
    method: "POST", url: `https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/${project}/domains`,
    headers: { authorization: "Bearer " + token }, json: { name: domain },
  });
  const dup = /already|exists/i.test(JSON.stringify(r.json?.errors ?? ""));
  if ((r.ok && r.json?.success !== false) || dup) { ctx.say(`${domain} added to the Pages project ${project}.`); return true; }
  return false;
}

async function relayStep(ctx, i, st, tmp) {
  const relayName = `${i.workerName}-relay`.slice(0, 58);
  const dir = path.join(tmp, "relay");
  const worker = await ctx.fs.readFile(path.join(ctx.pkgRoot, "relay", "_worker.js"));
  const tpl = await ctx.fs.readFile(path.join(ctx.pkgRoot, "relay", "wrangler.template.toml"));
  if (!worker || !tpl) throw new CliError("relay/ files are missing from the package.");
  await ctx.fs.writeFile(path.join(dir, "_worker.js"), worker);
  await ctx.fs.writeFile(path.join(dir, "wrangler.toml"), renderTemplate(tpl, { RELAY_NAME: relayName, WORKER_NAME: i.workerName }));
  // --force: recent wrangler delegates `pages project create` to Workers and fails; --force creates the classic Pages project (only needed once).
  const created = await wr(ctx, ["pages", "project", "create", relayName, "--production-branch", "main", "--force"], { cwd: dir });
  if (created.code !== 0 && !/already exists|already taken/i.test(created.stdout + created.stderr)) throw new CliError("wrangler pages project create failed.", { hint: ctx.redact((created.stderr || created.stdout).slice(-400)) });
  const dep = await wrOk(ctx, ["pages", "deploy", ".", "--project-name", relayName, "--branch", "main", "--commit-dirty=true"], { cwd: dir }, "wrangler pages deploy");
  const relayUrl = parsePagesUrl(dep.stdout + dep.stderr) || `https://${relayName}.pages.dev`;
  st.relayName = relayName; st.relayUrl = relayUrl;
  await writeState(ctx, st);
  ctx.say("Relay deployed: " + relayUrl);
  const attached = await attachPagesDomain(ctx, { tmp, project: relayName, domain: i.payDomain });
  if (attached) st.relayDomainAttached = true;
  else ctx.human(`Add ${i.payDomain} to the Pages project: Cloudflare dashboard (the same account as above) > Workers & Pages > ${relayName} > Custom domains > Set up a domain.`);
  ctx.human(`At your DNS provider create (a Cloudflare zone: proxied record):`);
  ctx.say(`      CNAME  ${i.payDomain.split(".")[0]}  ->  ${relayName}.pages.dev`);
  ctx.say("      (the domain must be added to the Pages project too, or the host answers with a 522 error; DNS can take a few minutes)");
  ctx.say("      A plain curl on the host may get 403 \"Verifying your connection\" from Cloudflare: judge the page in a browser.");
  return relayUrl;
}

const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ""; } };

function webhookPlan(i, workerUrl) { return `${workerUrl}/webhooks/whop`; }

async function webhookStep(ctx, i, st, client, workerUrl, tmp, consts) {
  ctx.step(6, "Whop webhook");
  const url = webhookPlan(i, workerUrl);
  if (st.webhookId) {
    const r = await client.getWebhook(st.webhookId);
    if (r.ok) { ctx.say(`Webhook ${st.webhookId} already exists: kept (its signing secret stays in the Worker).`); return; }
    ctx.say("The saved webhook no longer exists: creating a new one.");
    delete st.webhookId;
  }
  const res = await client.createWebhook({ url, apiVersionDate: consts.whopVersion, title: "sidecart checkout", resourceId: i.companyId });
  const secret = res.json?.webhook_secret;
  if (secret) ctx.addSecret(secret);
  if (!res.ok || !res.json?.id || !secret) {
    ctx.warn(`Could not create the webhook through the API (${res.ok ? "no signing secret returned" : apiErrorText(res)}).`);
    const wh = scopeHint(res);
    if (wh) ctx.human(wh);
    if (res.ok && res.json?.id) await client.deleteWebhook(res.json.id);
    ctx.human("Create it by hand:");
    webhookManualSteps(i.mode, url).forEach((l) => ctx.say("  " + l.replace("<your worker name>", i.workerName)));
    st.webhookManual = true;
    await writeState(ctx, st);
    return;
  }
  st.webhookId = res.json.id; st.webhookUrl = url; delete st.webhookManual;
  await writeState(ctx, st);
  await wrOk(ctx, ["secret", "bulk", "--name", i.workerName], { cwd: tmp, input: JSON.stringify({ WHOP_WEBHOOK_SECRET: secret }) }, "wrangler secret bulk");
  ctx.say(`Webhook ${st.webhookId} created (${WHOP_EVENTS.join(", ")}), api version pinned to ${consts.whopVersion}. Signing secret stored in the Worker, not shown.`);
}

async function applePayStep(ctx, i, st, client) {
  ctx.step(7, "Apple Pay");
  if (!i.applePay) { ctx.say("Skipped (pass --apple-pay <domain> to register the payment page domain with Whop)."); return; }
  if (i.mode !== "live") { ctx.say("Skipped: Apple Pay and Google Pay are not available in the Whop sandbox. Run setup with --mode live to register the domain."); return; }
  const domain = i.applePay;
  if (i.payDomain && i.payDomain !== domain) ctx.warn(`--apple-pay ${domain} differs from --pay-domain ${i.payDomain}: Apple Pay only works on the host that serves the payment page.`);
  const shopHosts = [i.shop, hostOf(i.shopUrl)].filter(Boolean);
  if (shopHosts.includes(domain)) ctx.warn(`${domain} is the shop's own domain: Shopify already serves its own Apple Pay file there, so Whop cannot verify it (it stays "action_required"). Register the payment page host instead (pay.<your domain> or the Worker address).`);
  let r = await client.registerDomain(domain, i.companyId);
  let id = r.json?.id;
  if (r.status === 409) {
    const f = await client.findDomain(domain, i.companyId);
    id = f.json?.data?.[0]?.id;
    if (!id) throw new CliError("Whop says the domain exists but it could not be found.");
    r = await client.patchDomain(id);
  }
  if (!r.ok || !id) {
    ctx.warn(`Apple Pay registration failed (${apiErrorText(r)}).`);
    const h = scopeHint(r);
    ctx.human(h || "Register the domain in Whop dashboard > Websites, then use Fix Apple Pay > Check now.");
    return;
  }
  st.appleDomainId = id; st.appleDomain = domain;
  await writeState(ctx, st);
  let state = r.json?.apple_pay?.state;
  // The reference install: a new domain sat on "pending" until POST /domains/<id>/check was called, then turned "ready" in seconds.
  for (let n = 0; n < 8 && state !== "ready" && state !== "action_required"; n++) {
    await ctx.clock.sleep(4000);
    const c = await client.checkDomain(id);
    state = c.json?.apple_pay?.state ?? state;
    if (state === "ready" || state === "action_required") break;
    const g = await client.getDomain(id);
    state = g.json?.apple_pay?.state ?? state;
  }
  if (state === "ready") ctx.say(`Apple Pay is ready on ${domain} (this also enables Google Pay).`);
  else if (state === "action_required") {
    ctx.human(`Apple could not fetch the verification file. It is served by the Worker at https://${domain}/.well-known/apple-developer-merchantid-domain-association : make sure ${domain} points to the payment page, then Whop dashboard > Websites > ${domain} > Fix Apple Pay > Check now.`);
  } else ctx.say(`Apple Pay is still ${state || "pending"} for ${domain}: check it later with "sidecart status".`);
}

async function themeStep(ctx, i, st, sc, theme, payUrl) {
  ctx.step(8, "Shopify theme");
  const pixelId = i.metaPixel || "";
  if (ctx.flags["no-theme"] || !theme) {
    const files = await themeFilesToInstall(ctx, { payUrl, pixelId });
    await writeManualFallback(ctx, st, files, ctx.flags["no-theme"] ? "Theme step skipped (--no-theme)." : "No theme chosen.");
    return { installed: false, manual: true };
  }
  return installTheme(ctx, { sc, state: st, theme, payUrl, pixelId });
}

export const CHECKLIST = (workerUrl, mode, payUrl) => [
  `Open ${workerUrl}/api/health : it must answer {"ok":true,"mode":"${mode}"}.`,
  mode === "test"
    ? "On the theme preview (/?preview_theme_id=<id>), add a product to the cart and click Checkout. Pay with 4242 4242 4242 4242, any future date, any CVC (Apple Pay and Google Pay do not exist in the Whop sandbox; --mode test is not verified in real use)."
    : "Run `npx github:tao-clstr/sidecart test-buy`: it prints the preview link with a one-payment, 15-minute test token. Open it, add a product, click Checkout and pay by card: the charge is the Whop minimum (1.00 in the currency), not the cart total.",
  "Shopify admin > Orders: the order is there, tagged sidecart-test, paid, and the stock went down (a few seconds after the payment). Whop dashboard > Developer > Webhooks: the delivery of payment.succeeded shows a 200.",
  "Run `npx github:tao-clstr/sidecart test-buy --refund`: it refunds that payment through Whop and checks that Shopify recorded the refund.",
  "Apple Pay on an iPhone: run `npx github:tao-clstr/sidecart test-buy` again, then type your email in the Email field BEFORE tapping the Apple Pay button. With the field empty the Wallet email is sent and Whop can answer \"This purchase cannot be completed for this buyer\". Check the order, then `--refund` again.",
  mode === "test" ? "When satisfied, publish the theme copy and run setup again with --mode live." : `Payment page address in the theme: ${payUrl}. When satisfied, publish the theme copy (or re-run with --theme main).`,
];

export async function setup(ctx) {
  const i = await collectInputs(ctx);
  if (i.mode === "live" && !ctx.dryRun && !ctx.flags.yes) {
    if (!ctx.interactive) throw new CliError("Live mode takes real money: confirm with --yes (together with --mode live).");
    if (!(await ctx.prompt.confirm("LIVE mode charges real cards. Continue?", false))) throw new CliError("Cancelled.");
  }
  if (ctx.dryRun) ctx.say("DRY RUN: nothing below is executed or written. Every call is printed with secrets masked; answers are fake.");
  const consts = await readWorkerConstants(ctx);
  const tmp = await ctx.fs.tmpdir("sidecart-");
  try {
    await prerequisites(ctx);
    await cloudflareLogin(ctx);
    const whop = await whopStep(ctx, i, consts);
    const { sc, theme } = await shopifyStep(ctx, i, consts);
    const prev = (await readState(ctx, i.shop)) || {};
    const st = { ...prev, version: 1, shop: i.shop, mode: i.mode, createdAt: prev.createdAt || ctx.clock.now().toISOString() };

    // The pay domain decides whether the Worker config gets a custom-domain route, so look at it before deploying.
    if (i.payDomain) { const z = await detectZone(ctx, i.payDomain, tmp); i.zone = z === null ? (ctx.interactive ? await ctx.prompt.confirm(`Is the domain of ${i.payDomain} managed in this Cloudflare account?`, false) : false) : z; }
    const workerUrl = await deployWorker(ctx, i, st, consts, tmp);

    ctx.step(5, "Payment page address");
    let payBase = workerUrl, relayNote = null;
    if (!i.payDomain) ctx.say("No --pay-domain: the payment page lives on the workers.dev address.");
    else {
      st.payDomain = i.payDomain;
      let target = "https://" + i.payDomain;
      if (i.zone) ctx.say(`${i.payDomain} is in your Cloudflare account: the Worker serves it through a custom domain route (DNS record and certificate are created by Cloudflare).`);
      else { relayNote = await relayStep(ctx, i, st, tmp); }
      const probe = await health(ctx, target, null, i.zone ? 3 : 1);
      if (probe.ok) payBase = target;
      else {
        payBase = i.zone ? workerUrl : relayNote;
        ctx.warn(`${target} does not answer yet (${probe.detail}). The theme will use ${payBase} for now: run setup again once the domain works to switch it.`);
      }
    }
    st.payUrl = payBase.replace(/\/+$/, "") + "/";
    await writeState(ctx, st);

    await webhookStep(ctx, i, st, whop, workerUrl, tmp, consts);
    await recordVersions(ctx, st, tmp);
    await applePayStep(ctx, i, st, whop);
    const themeRes = await themeStep(ctx, i, st, sc, theme, st.payUrl);

    ctx.step(9, "Done");
    await writeState(ctx, st);
    ctx.say(`Worker:        ${workerUrl}`);
    ctx.say(`Payment page:  ${st.payUrl}`);
    ctx.say(`Mode:          ${i.mode}`);
    ctx.say(`State file:    ${ctx.stateDir}/${shopSlug(i.shop)}.json (no secrets inside)`);
    ctx.say("\nChecklist:");
    CHECKLIST(workerUrl, i.mode, st.payUrl).forEach((l, n) => ctx.say(`  ${n + 1}. ${l}`));
    if (ctx.flags.json) ctx.io.out(JSON.stringify({ ok: true, dryRun: ctx.dryRun, shop: i.shop, mode: i.mode, workerUrl, payUrl: st.payUrl, webhookId: st.webhookId ?? null, themeInstalled: themeRes.installed, themeManual: themeRes.manual }, null, 2));
    return 0;
  } finally {
    await ctx.fs.rm(tmp);
  }
}
