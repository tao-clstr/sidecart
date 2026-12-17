// Tiny argument parser: no dependency. `--flag value`, `--flag=value`, booleans, and `--theme` / `--version` which take an optional value.
const VALUE = new Set([
  "mode", "currency", "markets", "apple-pay", "pay-domain", "meta-pixel", "meta-token", "meta-test-code", "shipping", "worker-name",
  "shop", "shop-url", "brand-name", "gateway-name", "products", "whop-company", "whop-product", "cloudflare-zone", "state-dir",
]);
const OPTIONAL_VALUE = new Set(["theme", "version"]);
const BOOL = new Set(["dry-run", "yes", "non-interactive", "json", "help", "force", "refund", "no-theme", "verbose"]);
const SHORT = { h: "help", y: "yes" };

export class UsageError extends Error {}

export function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (/^-[a-z]$/.test(a)) {
      const long = SHORT[a[1]];
      if (!long) throw new UsageError("Unknown option " + a);
      flags[long] = true;
      continue;
    }
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const eq = a.indexOf("=");
    const name = a.slice(2, eq === -1 ? undefined : eq);
    const inline = eq === -1 ? undefined : a.slice(eq + 1);
    if (BOOL.has(name)) { flags[name] = inline === undefined ? true : inline !== "false"; continue; }
    if (VALUE.has(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined || (inline === undefined && v.startsWith("--"))) throw new UsageError("Option --" + name + " needs a value");
      flags[name] = v;
      continue;
    }
    if (OPTIONAL_VALUE.has(name)) {
      if (inline !== undefined) flags[name] = inline;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("-")) flags[name] = argv[++i];
      else flags[name] = true;
      continue;
    }
    throw new UsageError("Unknown option --" + name);
  }
  return { command: positional[0], rest: positional.slice(1), flags };
}
