// `sidecart uninstall`: theme first (so visitors never get redirected to a deleted page), then webhook, relay, Worker, KV. Orders are never touched.
import { CliError, resolveInput } from "./context.js";
import { resolveState, removeState } from "./state.js";
import { wr } from "./wrangler.js";
import { whopClient } from "./whop.js";
import { shopifyFromEnv } from "./rollback.js";
import { restoreTheme } from "./themeinstall.js";
import { readWorkerConstants } from "./setup.js";

export async function uninstall(ctx) {
  const st = await resolveState(ctx);
  const consts = await readWorkerConstants(ctx);
  ctx.say(`About to remove for ${st.shop}: theme changes${st.webhookId ? ", Whop webhook " + st.webhookId : ""}${st.relayName ? ", Pages project " + st.relayName : ""}, Worker ${st.workerName}, KV ${st.kvName || st.kvId}.`);
  ctx.say("Shopify orders and Whop payments are not touched. The Apple Pay domain, if any, stays registered in Whop.");
  if (!ctx.flags.yes && !ctx.dryRun) {
    if (!ctx.interactive) throw new CliError("Uninstall deletes cloud resources: confirm with --yes.");
    if (!(await ctx.prompt.confirm("Delete all of this?", false))) throw new CliError("Cancelled.");
  }
  const failures = [];

  ctx.step(1, "Shopify theme");
  if (st.themeBackup) {
    try {
      const sc = await shopifyFromEnv(ctx, st);
      const r = await restoreTheme(ctx, { sc, state: st });
      if (!r.restored) failures.push("theme");
    } catch (e) { ctx.warn("Theme not restored: " + ctx.redact(e.message)); failures.push("theme"); }
  } else ctx.say("No theme change was made through the API.");
  if (failures.includes("theme") && !ctx.flags.force) {
    throw new CliError("Stopped before deleting the Worker: the theme still sends buyers to it.", { hint: "Remove the theme lines by hand (see above), then run uninstall again, or pass --force to delete anyway." });
  }

  ctx.step(2, "Whop webhook");
  if (st.webhookId) {
    const key = await resolveInput(ctx, { env: "WHOP_API_KEY", question: "Whop API key (to delete the webhook):", secret: true });
    if (!key) { ctx.warn(`WHOP_API_KEY not set: delete webhook ${st.webhookId} by hand in the Whop dashboard.`); failures.push("webhook"); }
    else {
      const r = await whopClient(ctx, { mode: st.mode, apiKey: key, versionDate: consts.whopVersion }).deleteWebhook(st.webhookId);
      if (r.ok || r.status === 404) ctx.say("Webhook deleted.");
      else { ctx.warn(`Could not delete the webhook (HTTP ${r.status}): delete it by hand in the Whop dashboard.`); failures.push("webhook"); }
    }
  } else ctx.say("No webhook recorded.");

  const run = async (label, args, input) => {
    const r = await wr(ctx, args, { input });
    if (r.code === 0) ctx.say(label + ": deleted.");
    else { ctx.warn(`${label}: wrangler failed (exit ${r.code}). ${ctx.redact((r.stderr || r.stdout).trim().slice(-200))}`); failures.push(label); }
  };
  ctx.step(3, "Cloudflare resources");
  if (st.relayName) await run("Pages relay " + st.relayName, ["pages", "project", "delete", st.relayName, "--yes"]);
  await run("Worker " + st.workerName, ["delete", "--name", st.workerName, "--force"]);
  if (st.kvId) await run("KV namespace", ["kv", "namespace", "delete", "--namespace-id", st.kvId, "--skip-confirmation"]);

  if (failures.length === 0) { await removeState(ctx, st.shop); ctx.say("\nUninstalled. The local state file was removed; theme backups stay in " + ctx.stateDir + " until you delete them."); return 0; }
  ctx.say(`\nFinished with items to handle by hand: ${failures.join(", ")}. The state file was kept so you can run uninstall again.`);
  return 1;
}
