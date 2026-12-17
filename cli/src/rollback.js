// `sidecart rollback`: previous Worker version (or --version <id>), then a health check. `rollback --theme` restores the theme backup.
import { CliError, resolveInput } from "./context.js";
import { resolveState, writeState } from "./state.js";
import { wr, wrOk, parseVersionIds } from "./wrangler.js";
import { health } from "./setup.js";
import { getToken, shopifyClient } from "./shopify.js";
import { readWorkerConstants } from "./setup.js";
import { restoreTheme } from "./themeinstall.js";

export async function shopifyFromEnv(ctx, st) {
  const missing = [];
  const clientId = await resolveInput(ctx, { env: "SHOPIFY_CLIENT_ID", question: "Shopify app client id:", missing });
  const clientSecret = await resolveInput(ctx, { env: "SHOPIFY_CLIENT_SECRET", question: "Shopify app client secret:", secret: true, missing });
  if (missing.length) throw new CliError("Missing: " + missing.join(", "));
  const consts = await readWorkerConstants(ctx);
  const tok = await getToken(ctx, { shop: st.shop, clientId, clientSecret });
  return shopifyClient(ctx, { shop: st.shop, token: tok.token, version: consts.shopifyVersion });
}

export async function rollback(ctx) {
  const st = await resolveState(ctx);
  if (ctx.flags.theme === true) {
    ctx.step(1, "Restore the theme backup");
    const sc = await shopifyFromEnv(ctx, st);
    const r = await restoreTheme(ctx, { sc, state: st });
    return r.restored ? 0 : 1;
  }
  ctx.step(1, "Rollback the Worker");
  const list = await wrOk(ctx, ["versions", "list", "--name", st.workerName, "--json"], {}, "wrangler versions list");
  const ids = parseVersionIds(list.stdout);
  if (ids.length === 0) throw new CliError("wrangler returned no version for this Worker.");
  let target = typeof ctx.flags.version === "string" ? ctx.flags.version : undefined;
  if (target && !ids.includes(target)) ctx.warn(`Version ${target} is not among the ${ids.length} most recent ones; wrangler will tell if it exists.`);
  if (!target) {
    if (ids.length < 2) throw new CliError("There is no previous version to roll back to.", { hint: "Versions: " + ids.join(", ") });
    target = ids[1];
  }
  ctx.say(`Current version ${ids[0]}; rolling back to ${target}.`);
  if (ctx.interactive && !(await ctx.prompt.confirm("Continue?", true))) throw new CliError("Cancelled.");
  await wrOk(ctx, ["rollback", target, "--name", st.workerName, "--message", "sidecart rollback", "--yes"], {}, "wrangler rollback");
  st.versions = [target, ...ids.filter((x) => x !== target)].slice(0, 10);
  if (!ctx.dryRun) await writeState(ctx, st);
  const h = await health(ctx, st.workerUrl, st.mode);
  ctx.say(h.ok ? `Health: ok (mode ${h.mode}).` : `Health check failed (${h.detail}).`);
  return h.ok ? 0 : 1;
}
