// Secret masking. Every value registered as a secret, every bearer token and every value stored under a sensitive key is replaced by ***.
const SENSITIVE_KEY = /secret|token|api[_-]?key|password|authorization|credential/i;

export function makeRedactor() {
  const secrets = new Set();
  const add = (v) => { if (typeof v === "string" && v.trim().length >= 4) secrets.add(v.trim()); };
  const text = (input) => {
    let s = String(input ?? "");
    for (const v of secrets) s = s.split(v).join("***");
    return s
      .replace(/(Bearer\s+)[^\s"',]+/gi, "$1***")
      .replace(/((?:client_secret|access_token|api_key|webhook_secret)=)[^&\s"']+/gi, "$1***")
      .replace(/\b(shp(?:at|ss|ca|pa)_[A-Za-z0-9]+|ws_[A-Za-z0-9_]{8,})\b/g, "***");
  };
  const deep = (v, key = "") => {
    if (v === null || v === undefined) return v;
    if (typeof v === "string" || typeof v === "number") return SENSITIVE_KEY.test(key) && String(v) !== "" ? "***" : typeof v === "string" ? text(v) : v;
    if (Array.isArray(v)) return v.map((x) => deep(x, key));
    if (typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x, k)]));
    return v;
  };
  return { add, text, deep, secrets };
}
