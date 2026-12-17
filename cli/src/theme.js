// Pure text helpers for the theme: the render lines in layout/theme.liquid and the snippet bodies.
import crypto from "node:crypto";

export const LAYOUT = "layout/theme.liquid";
export const CHECKOUT_SNIPPET = "snippets/sidecart-checkout.liquid";
export const PIXEL_SNIPPET = "snippets/sidecart-meta-pixel.liquid";
export const CHECKOUT_LINE = "{% render 'sidecart-checkout' %}";
export const PIXEL_LINE = "{% render 'sidecart-meta-pixel' %}";

const hasLine = (src, name) => new RegExp(`\\{%-?\\s*render\\s+'${name}'\\s*-?%\\}`).test(src);
export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const eol = (src) => (src.includes("\r\n") ? "\r\n" : "\n");

function insertAtLineStart(src, idx, line) {
  const ls = src.lastIndexOf("\n", idx - 1) + 1;
  const before = src.slice(ls, idx);
  if (/^[ \t]*$/.test(before)) return src.slice(0, ls) + before + line + eol(src) + src.slice(ls);
  return src.slice(0, idx) + line + eol(src) + src.slice(idx);
}

// Adds the render lines. Idempotent: a line already present is never added twice. Returns { text, changed }.
export function insertRender(src, { pixel = false } = {}) {
  let text = src;
  if (pixel && !hasLine(text, "sidecart-meta-pixel")) {
    const m = /\{\{-?\s*content_for_header\s*-?\}\}/.exec(text);
    if (m) {
      const nl = text.indexOf("\n", m.index);
      const lineStart = text.lastIndexOf("\n", m.index) + 1;
      const indent = /^[ \t]*/.exec(text.slice(lineStart))[0];
      const at = nl === -1 ? text.length : nl + 1;
      text = text.slice(0, at) + (nl === -1 ? eol(text) : "") + indent + PIXEL_LINE + eol(text) + text.slice(at);
    } else {
      const head = text.search(/<\/head>/i);
      if (head === -1) throw new Error("layout/theme.liquid has no content_for_header or </head>");
      text = insertAtLineStart(text, head, PIXEL_LINE);
    }
  }
  if (!hasLine(text, "sidecart-checkout")) {
    const idx = text.toLowerCase().lastIndexOf("</body>");
    if (idx === -1) throw new Error("layout/theme.liquid has no </body>");
    text = insertAtLineStart(text, idx, CHECKOUT_LINE);
  }
  return { text, changed: text !== src };
}

// Removes our render lines (whole lines when they stand alone).
export function removeRender(src) {
  const whole = /^[ \t]*\{%-?\s*render\s+'(?:sidecart-checkout|sidecart-meta-pixel)'\s*-?%\}[ \t]*\r?\n/gm;
  let out = src.replace(whole, "");
  out = out.replace(/\{%-?\s*render\s+'(?:sidecart-checkout|sidecart-meta-pixel)'\s*-?%\}/g, "");
  return out;
}

export const hasRender = (src) => hasLine(src, "sidecart-checkout");

export function fillSnippet(tpl, token, value) {
  return tpl.split("{{" + token + "}}").join(value);
}
