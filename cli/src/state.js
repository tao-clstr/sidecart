// Local state: one json file per shop, never any secret. Backups of theme files live next to it.
import path from "node:path";
import { CliError } from "./context.js";

export const shopSlug = (shop) => String(shop).toLowerCase().replace(/\.myshopify\.com$/, "").replace(/[^a-z0-9-]/g, "-");
export const statePath = (ctx, shop) => path.join(ctx.stateDir, shopSlug(shop) + ".json");
export const backupDir = (ctx, shop) => path.join(ctx.stateDir, shopSlug(shop) + ".backup");
export const manualDir = (ctx, shop) => path.join(ctx.stateDir, shopSlug(shop) + ".manual");

export async function readState(ctx, shop) {
  const raw = await ctx.fs.readFile(statePath(ctx, shop));
  return raw ? JSON.parse(raw) : null;
}

export async function writeState(ctx, state) {
  const text = JSON.stringify({ ...state, updatedAt: ctx.clock.now().toISOString() }, null, 2) + "\n";
  await ctx.fs.writeFile(statePath(ctx, state.shop), text, { mode: 0o600 });
}

export async function removeState(ctx, shop) { await ctx.fs.rm(statePath(ctx, shop)); }

// Which shop a command is about: --shop, SHOPIFY_STORE, or the only state file present.
export async function resolveState(ctx) {
  const shop = ctx.flags.shop || ctx.env.SHOPIFY_STORE;
  if (shop) {
    const st = await readState(ctx, shop);
    if (!st) throw new CliError(`No saved setup for ${shop} in ${ctx.stateDir}. Run "sidecart setup" first.`);
    return st;
  }
  const files = (await ctx.fs.readdir(ctx.stateDir)).filter((f) => f.endsWith(".json"));
  if (files.length === 0) throw new CliError(`No saved setup found in ${ctx.stateDir}. Run "sidecart setup" first.`);
  if (files.length > 1) throw new CliError("Several shops are set up here: pass --shop my-shop.myshopify.com.", { hint: files.join(", ") });
  return JSON.parse(await ctx.fs.readFile(path.join(ctx.stateDir, files[0])));
}
