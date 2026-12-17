// Cloudflare Pages relay: serves the payment page and API on your own subdomain (for example pay.example.com).
// Every request goes to the checkout Worker through the service binding CHECKOUT, so the Worker sees the original host.
// No static asset is ever served: this function answers everything, so nothing else in this folder is public.
export default { fetch: (req, env) => env.CHECKOUT.fetch(req) };
