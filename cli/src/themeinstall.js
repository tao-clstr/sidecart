// Theme step: choose the theme, back up what we touch, install the snippet and the render line, or fall back to manual steps.
import path from "node:path";
import { CliError } from "./context.js";
import { backupDir, manualDir, writeState } from "./state.js";
import {
  LAYOUT, CHECKOUT_SNIPPET, PIXEL_SNIPPET, CHECKOUT_LINE, PIXEL_LINE, insertRender, removeRender, fillSnippet, sha256,
} from "./theme.js";
import { readThemeFiles, upsertThemeFiles, deleteThemeFiles, duplicateTheme } from "./shopify.js";

const numericId = (gid) => String(gid).split("/").pop();
const toGid = (id) => (String(id).startsWith("gid://") ? String(id) : "gid://shopify/OnlineStoreTheme/" + id);

// Returns the theme to install into, or null (then the caller prints the manual steps). Never picks the live theme by default.
export async function chooseTheme(ctx, themes, sc) {
  const flag = ctx.flags.theme;
  const live = themes.find((t) => t.role === "MAIN");
  const confirmLive = async () => {
    if (ctx.dryRun) return true;
    if (ctx.interactive) return ctx.prompt.confirm(`"${live.name}" is your LIVE theme: visitors will be redirected to the payment page as soon as it is written. Continue?`, false);
    return Boolean(ctx.flags.yes);
  };
  if (flag === "main") {
    if (!live) throw new CliError("No published theme found.");
    if (!(await confirmLive())) throw new CliError('Not touching the live theme. Pass --theme <id> of an unpublished copy, or confirm with --yes.');
    return live;
  }
  if (flag && flag !== true) {
    const t = themes.find((x) => numericId(x.id) === numericId(flag));
    if (!t) throw new CliError(`Theme ${flag} not found. Available: ${themes.map((x) => `${numericId(x.id)} ${x.name} (${x.role})`).join(", ")}`);
    if (t.role === "MAIN") throw new CliError(`Theme ${flag} is the live theme. To install there on purpose, pass --theme main.`);
    return t;
  }
  const drafts = themes.filter((t) => t.role === "UNPUBLISHED");
  if (drafts.length === 1) { ctx.say(`Theme: using the only unpublished theme "${drafts[0].name}" (${numericId(drafts[0].id)}). Check that it is a recent copy of your live theme: the buyer test is only meaningful on a copy that looks like the real shop (pass --theme <id> to choose another).`); return drafts[0]; }
  if (drafts.length > 1) {
    if (ctx.interactive) return drafts[(await ctx.prompt.choose("Which unpublished theme should receive the checkout button?", drafts.map((d) => `${d.name} (${numericId(d.id)})`)))];
    ctx.warn("Several unpublished themes: pass --theme <id>. Falling back to manual theme steps. " + drafts.map((d) => `${numericId(d.id)} ${d.name}`).join(", "));
    return null;
  }
  // No unpublished theme: copy the LIVE theme (the reference install previewed on a copy of the current live theme, so the buyer test looks
  // like the real shop), after a yes. Only unpublished copies are touched; nothing goes live.
  if (live && sc) {
    const name = `${live.name} - sidecart`.slice(0, 100);
    if (ctx.dryRun) { ctx.say(`(dry run) would duplicate the live theme "${live.name}" as the unpublished "${name}".`); return null; }
    const go = ctx.interactive ? await ctx.prompt.confirm(`No unpublished theme: duplicate the live theme "${live.name}" as "${name}" (unpublished, nobody sees it)?`, true) : Boolean(ctx.flags.yes);
    if (go) {
      const d = await duplicateTheme(ctx, sc, live.id, name);
      if (!d.denied) { ctx.say(`Duplicated the live theme as the unpublished "${d.theme.name}" (${numericId(d.theme.id)}).`); return d.theme; }
      ctx.warn("Shopify answered ACCESS_DENIED while duplicating the theme.");
    }
  }
  ctx.human("There is no unpublished theme. In Shopify admin: Online Store > Themes > your live theme > ... > Duplicate, then run this command again (or pass --theme <id>).");
  return null;
}

export async function themeFilesToInstall(ctx, { payUrl, pixelId }) {
  const checkoutTpl = await ctx.fs.readFile(path.join(ctx.pkgRoot, "theme", "snippets", "sidecart-checkout.liquid"));
  if (!checkoutTpl) throw new CliError("theme/snippets/sidecart-checkout.liquid is missing from the package.");
  const files = { [CHECKOUT_SNIPPET]: fillSnippet(checkoutTpl, "PAY_URL", payUrl) };
  if (pixelId) {
    const pixTpl = await ctx.fs.readFile(path.join(ctx.pkgRoot, "theme", "snippets", "sidecart-meta-pixel.liquid"));
    if (!pixTpl) throw new CliError("theme/snippets/sidecart-meta-pixel.liquid is missing from the package.");
    files[PIXEL_SNIPPET] = fillSnippet(pixTpl, "PIXEL_ID", pixelId);
  }
  return files;
}

export async function writeManualFallback(ctx, state, files, reason) {
  const dir = manualDir(ctx, state.shop);
  const written = [];
  for (const [name, body] of Object.entries(files)) {
    const p = path.join(dir, name.replace(/\//g, "__"));
    await ctx.fs.writeFile(p, body);
    written.push(p);
  }
  ctx.warn(reason);
  ctx.say("Manual theme steps (3):");
  ctx.say("  1. [HUMAN] Shopify admin > Online Store > Themes > duplicate your live theme, then ... > Edit code on the copy.");
  ctx.say("  2. [HUMAN] Add a snippet named sidecart-checkout (and sidecart-meta-pixel if you use Meta) and paste the file(s) written here:");
  written.forEach((p) => ctx.say("       " + p));
  ctx.say(`  3. [HUMAN] In layout/theme.liquid add ${CHECKOUT_LINE} right before </body>${files[PIXEL_SNIPPET] ? ` and ${PIXEL_LINE} right after {{ content_for_header }}` : ""}. Preview the copy, then publish it.`);
  return written;
}

export async function installTheme(ctx, { sc, state, theme, payUrl, pixelId }) {
  const themeId = theme.id;
  const files = await themeFilesToInstall(ctx, { payUrl, pixelId });
  const watched = [LAYOUT, CHECKOUT_SNIPPET, PIXEL_SNIPPET];
  const before = await readThemeFiles(sc, themeId, watched);
  const layout = before.get(LAYOUT);
  if (layout === undefined) throw new CliError(`Theme "${theme.name}" has no ${LAYOUT}.`);

  // Backup: written once per theme, never overwritten by a later run (the first copy is the original).
  if (state.themeBackup?.themeId !== themeId) {
    const dir = path.join(backupDir(ctx, state.shop), numericId(themeId));
    const rec = {};
    for (const name of watched) {
      if (before.has(name)) {
        const p = path.join(dir, name.replace(/\//g, "__"));
        await ctx.fs.writeFile(p, before.get(name));
        rec[name] = { existed: true, path: p };
      } else rec[name] = { existed: false };
    }
    state.themeBackup = { themeId, themeName: theme.name, files: rec, createdAt: ctx.clock.now().toISOString() };
    ctx.say(`Backed up ${watched.filter((n) => before.has(n)).join(", ")} to ${dir}`);
  }
  const { text: newLayout, changed } = insertRender(layout, { pixel: Boolean(pixelId) });
  const payload = { ...files };
  if (changed) payload[LAYOUT] = newLayout;
  const res = await upsertThemeFiles(sc, themeId, payload);
  state.themeId = themeId; state.themeName = theme.name;
  if (res.denied) {
    await writeState(ctx, state);
    const manual = await writeManualFallback(ctx, state, files,
      "Shopify answered ACCESS_DENIED: writing theme files needs the write_themes scope plus an exemption granted by Shopify. Nothing was changed in the theme.");
    state.themeManual = manual;
    await writeState(ctx, state);
    return { installed: false, manual: true };
  }
  state.themeInstalled = { layoutSha: sha256(changed ? newLayout : layout), at: ctx.clock.now().toISOString(), pixel: Boolean(pixelId) };
  await writeState(ctx, state);
  ctx.say(`Theme "${theme.name}": snippet written, ${changed ? "render line added to" : "render line already in"} ${LAYOUT}.`);
  return { installed: true, manual: false };
}

// Puts the theme back: exact bytes of the backup when the layout is still what we wrote, otherwise only our lines are removed.
export async function restoreTheme(ctx, { sc, state }) {
  const bk = state.themeBackup;
  if (!bk) { ctx.say("Theme: nothing was installed through the API, nothing to restore."); return { restored: true, skipped: true }; }
  const current = await readThemeFiles(sc, bk.themeId, [LAYOUT, CHECKOUT_SNIPPET, PIXEL_SNIPPET]);
  const payload = {};
  const toDelete = [];
  const curLayout = current.get(LAYOUT);
  const layoutBk = bk.files[LAYOUT];
  if (curLayout !== undefined && layoutBk?.existed) {
    const original = await ctx.fs.readFile(layoutBk.path);
    if (original === null) throw new CliError(`Backup file ${layoutBk.path} is missing: remove the render line by hand.`);
    if (state.themeInstalled?.layoutSha && sha256(curLayout) === state.themeInstalled.layoutSha) { if (curLayout !== original) payload[LAYOUT] = original; }
    else {
      const stripped = removeRender(curLayout);
      if (stripped !== curLayout) payload[LAYOUT] = stripped;
      if (stripped !== curLayout) ctx.warn(`${LAYOUT} changed since setup: only the sidecart render line(s) were removed, the rest was kept.`);
    }
  }
  for (const name of [CHECKOUT_SNIPPET, PIXEL_SNIPPET]) {
    const rec = bk.files[name];
    if (rec?.existed) {
      const original = await ctx.fs.readFile(rec.path);
      if (original !== null && current.get(name) !== original) payload[name] = original;
    } else if (current.has(name)) toDelete.push(name);
  }
  if (Object.keys(payload).length) {
    const r = await upsertThemeFiles(sc, bk.themeId, payload);
    if (r.denied) return manualRestore(ctx, toDelete);
  }
  if (toDelete.length) {
    const r = await deleteThemeFiles(sc, bk.themeId, toDelete);
    if (r.denied) return manualRestore(ctx, toDelete);
  }
  ctx.say(`Theme "${bk.themeName}" restored (${Object.keys(payload).length} file(s) rewritten, ${toDelete.length} deleted).`);
  return { restored: true };
}

function manualRestore(ctx, toDelete) {
  ctx.warn("Shopify answered ACCESS_DENIED while restoring the theme.");
  ctx.human(`In Shopify admin > Edit code: remove ${CHECKOUT_LINE} (and ${PIXEL_LINE}) from ${LAYOUT}, and delete the snippet(s) ${[CHECKOUT_SNIPPET, PIXEL_SNIPPET].join(", ")}.`);
  return { restored: false, manual: true };
}
