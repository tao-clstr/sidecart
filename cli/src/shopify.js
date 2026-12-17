// Shopify Admin client: client-credentials token (Dev Dashboard app), GraphQL, theme files.
import { CliError } from "./context.js";

export const SHOPIFY_SCOPES = ["read_products", "read_discounts", "write_orders", "read_orders", "read_themes", "write_themes", "read_markets"];
export const STORE_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;

export async function getToken(ctx, { shop, clientId, clientSecret }) {
  const res = await ctx.http.request({
    method: "POST", url: `https://${shop}/admin/oauth/access_token`,
    form: { grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret },
  });
  const err = res.json?.error;
  if (!res.ok || !res.json?.access_token) {
    if (err === "shop_not_permitted" || /shop_not_permitted/.test(res.text || "")) {
      throw new CliError("Shopify refused the token request: shop_not_permitted.", { hint: SHOP_NOT_PERMITTED_HELP });
    }
    throw new CliError(`Shopify did not give an access token (HTTP ${res.status}${err ? ", " + err : ""}).`, {
      hint: "Check the client id and secret (Dev Dashboard > your app > Settings) and that the app is installed on this store.",
    });
  }
  ctx.addSecret(res.json.access_token);
  const granted = String(res.json.scope || "").split(/[,\s]+/).filter(Boolean);
  return { token: res.json.access_token, granted, missingScopes: SHOPIFY_SCOPES.filter((s) => !granted.includes(s)) };
}

export const SHOP_NOT_PERMITTED_HELP = [
  "The client credentials grant only works when the app and the store belong to the same Shopify organization.",
  "  1. [HUMAN] Create the app in the Dev Dashboard (dev.shopify.com/dashboard) of the organization that owns the store,",
  "     or create the store from the Dev Dashboard (Dev stores) so that it belongs to your organization.",
  "  2. Release a version of the app with the scopes: " + SHOPIFY_SCOPES.join(", ") + ", then install it on the store.",
  "  3. Run setup again with that app's client id and secret.",
].join("\n");

export function shopifyClient(ctx, { shop, token, version }) {
  const url = `https://${shop}/admin/api/${version}/graphql.json`;
  return {
    async gql(query, variables) {
      const res = await ctx.http.request({ method: "POST", url, headers: { "x-shopify-access-token": token }, json: { query, variables } });
      if (res.status === 401 || res.status === 403) throw new CliError(`Shopify refused the request (HTTP ${res.status}).`, { hint: "The token may have expired (24 h) or lacks a scope." });
      return { status: res.status, data: res.json?.data ?? null, errors: res.json?.errors ?? [] };
    },
  };
}

export const isAccessDenied = (r) =>
  (Array.isArray(r.errors) ? r.errors : [r.errors]).some((e) => e && (e.extensions?.code === "ACCESS_DENIED" || /access denied|ACCESS_DENIED/i.test(e.message || ""))) ||
  JSON.stringify(r.data ?? "").includes("ACCESS_DENIED");

export const userErrorText = (list) => (list || []).map((e) => e.message || JSON.stringify(e)).join("; ");

export async function shopInfo(sc) {
  const r = await sc.gql("query { shop { name currencyCode primaryDomain { url } } }");
  if (!r.data?.shop) throw new CliError("Could not read the shop (name, currency).", { hint: JSON.stringify(r.errors).slice(0, 300) });
  return r.data.shop;
}

export async function marketNames(sc) {
  try {
    const r = await sc.gql("query { markets(first: 50) { nodes { id name } } }");
    return (r.data?.markets?.nodes ?? []).map((m) => m.name);
  } catch { return null; }
}

export async function listThemes(sc) {
  const r = await sc.gql("query { themes(first: 50) { nodes { id name role } } }");
  if (!r.data?.themes) throw new CliError("Could not list the themes (scope read_themes needed).", { hint: JSON.stringify(r.errors).slice(0, 300) });
  return r.data.themes.nodes;
}

const FILES_Q = `query ($id: ID!, $names: [String!]!) { theme(id: $id) { id files(filenames: $names, first: 10) { nodes { filename body { ... on OnlineStoreThemeFileBodyText { content } } } } } }`;
// -> Map filename -> content (only files that exist)
export async function readThemeFiles(sc, themeId, names) {
  const r = await sc.gql(FILES_Q, { id: themeId, names });
  const out = new Map();
  for (const n of r.data?.theme?.files?.nodes ?? []) if (typeof n.body?.content === "string") out.set(n.filename, n.body.content);
  if (!r.data?.theme) throw new CliError("Could not read the theme files.", { hint: JSON.stringify(r.errors).slice(0, 300) });
  return out;
}

const UPSERT_M = `mutation ($themeId: ID!, $files: [OnlineStoreThemeFilesUpsertFileInput!]!) { themeFilesUpsert(themeId: $themeId, files: $files) { upsertedThemeFiles { filename } userErrors { field message code } } }`;
export async function upsertThemeFiles(sc, themeId, files) {
  const r = await sc.gql(UPSERT_M, { themeId, files: Object.entries(files).map(([filename, value]) => ({ filename, body: { type: "TEXT", value } })) });
  if (isAccessDenied(r)) return { denied: true };
  const errs = r.data?.themeFilesUpsert?.userErrors ?? [];
  if (errs.some((e) => e.code === "ACCESS_DENIED")) return { denied: true };
  if (errs.length || !r.data?.themeFilesUpsert) throw new CliError("Shopify rejected the theme update: " + (userErrorText(errs) || JSON.stringify(r.errors).slice(0, 300)));
  return { denied: false };
}

const DELETE_M = `mutation ($themeId: ID!, $files: [String!]!) { themeFilesDelete(themeId: $themeId, files: $files) { deletedThemeFiles { filename } userErrors { field message code } } }`;
export async function deleteThemeFiles(sc, themeId, names) {
  const r = await sc.gql(DELETE_M, { themeId, files: names });
  if (isAccessDenied(r)) return { denied: true };
  const errs = r.data?.themeFilesDelete?.userErrors ?? [];
  if (errs.some((e) => e.code === "ACCESS_DENIED")) return { denied: true };
  if (errs.length) throw new CliError("Shopify rejected the theme file deletion: " + userErrorText(errs));
  return { denied: false };
}

const DUP_M = `mutation ($id: ID!, $name: String) { themeDuplicate(themeId: $id, name: $name) { newTheme { id name role processing } userErrors { field message code } } }`;
const PROC_Q = `query ($id: ID!) { theme(id: $id) { id role processing } }`;
// Copies a theme as an unpublished one (write_themes). The copy is built asynchronously: poll until processing is false.
export async function duplicateTheme(ctx, sc, themeId, name) {
  const r = await sc.gql(DUP_M, { id: themeId, name });
  const errs = r.data?.themeDuplicate?.userErrors ?? [];
  const t = r.data?.themeDuplicate?.newTheme;
  if (isAccessDenied(r) || errs.some((e) => e.code === "ACCESS_DENIED")) return { denied: true };
  if (errs.length || !t) throw new CliError("Shopify could not duplicate the theme: " + (userErrorText(errs) || JSON.stringify(r.errors).slice(0, 300)));
  let processing = t.processing;
  for (let n = 0; n < 40 && processing; n++) {
    await ctx.clock.sleep(3000);
    const p = await sc.gql(PROC_Q, { id: t.id });
    processing = p.data?.theme ? Boolean(p.data.theme.processing) : false;
  }
  return { denied: false, theme: { id: t.id, name: t.name, role: t.role || "UNPUBLISHED" } };
}
