// Apple Pay domain-association file, served at /.well-known/apple-developer-merchantid-domain-association.
// APPLE_PAY_ASSOC (a wrangler var), when set, is served as is. Otherwise the file is fetched, unmodified, from Whop's public
// download URL and cached briefly at the edge. Nothing is hardcoded.
export const APPLE_PAY_SOURCE = "https://whop.com/.well-known/apple-platform-integrator/apple-developer-merchantid-domain-association";
const TEXT = { "content-type": "text/plain; charset=utf-8" };

export async function applePayResponse(env) {
  const own = String(env.APPLE_PAY_ASSOC ?? "").trim();
  if (own) return new Response(own, { headers: TEXT });
  try {
    const res = await fetch(APPLE_PAY_SOURCE, { signal: AbortSignal.timeout(8000), cf: { cacheTtl: 300, cacheEverything: true } });
    if (!res.ok) return new Response("apple pay file unavailable", { status: 502, headers: TEXT });
    return new Response(await res.text(), { headers: { ...TEXT, "cache-control": "public, max-age=300" } });
  } catch {
    return new Response("apple pay file unavailable", { status: 502, headers: TEXT });
  }
}
