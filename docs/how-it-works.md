# How it works

## Pieces

| Piece | Role |
|---|---|
| Theme snippet (`theme/snippets/sidecart-checkout.liquid`) | Intercepts Checkout clicks, reads `/cart.js`, redirects to the payment page with variant ids, quantities, country, UTMs and the marketing-consent flag. Inert while its URL is empty. |
| Payment page | Served by the Worker (`GET /`), either on the Worker domain or on `pay.<your domain>` through a Cloudflare Pages relay (`relay/_worker.js`). Shows the summary and mounts the Whop embedded checkout. |
| Worker | Session route, webhook route, health route, Apple Pay verification file. |
| KV `PLANS` | Caches hidden one-time Whop plans per amount and currency. |
| Durable Object `CheckoutState` | One per session and one per payment: serialises webhooks, stores session state. |

## Routes

| Route | Purpose |
|---|---|
| `GET /` | Payment page |
| `GET /return` | Return page after payment |
| `GET /api/health` | Health and configuration check |
| `GET /.well-known/apple-developer-merchantid-domain-association` | Apple Pay verification file |
| `OPTIONS`, `POST /api/session` | Validate the cart, price it from Shopify, create the Whop checkout configuration |
| `POST /webhooks/whop` | Verify and process `payment.succeeded`, `refund.created`, `refund.updated` |

## Session

1. Validate variant ids and quantities (limits per variant and per cart).
2. Read real prices from Shopify; only allowed products pass; active automatic discounts are re-applied.
3. Add shipping, total, find or create the Whop plan for that amount and currency.
4. Save the session, create the Whop checkout configuration with the session id in its metadata (`cko_sid`).

## Webhook

1. Verify the signature on the raw body and the Whop business id.
2. Reload the session; check status, plan and that the paid amount equals the session total.
3. Create the paid Shopify order (financial status paid, one sale transaction, a `whop-<payment id>` tag, no customer email, stock decremented).
4. If the outcome of the order creation is unknown, wait, then search by tag before retrying, so no duplicate is created.

## Test purchase

`sidecart test-buy` writes `testbuy:<sha256 of the token>` to the KV namespace with a 15-minute ttl and an expiry inside the record. `POST /api/session` accepts an optional `tb`: absent means the normal path (Shopify price); present and valid (well formed, in KV, not expired, not burnt in the Durable Object) means the session charges the Whop minimum, with the products on the order at 0 and one shipping line carrying the charge; present and invalid is a 403, never a silent full price. The paid webhook burns the token (KV key deleted, burn mark in a Durable Object so a stale KV replica cannot revive it). Test sessions carry `cko_test=1` in the Whop metadata, which is how `--refund` finds them.

## Notes from a real install

- Whop: `POST /products` (hidden, shipping address collected, affiliate program off), `POST /webhooks` with `resource_id` set to the `biz_` id, one-time variants (`POST /variants`) per amount, `POST /checkout_configurations`. `redirect_url` must be https. Apple Pay: `POST /domains`, then `POST /domains/<id>/check` until `ready`.
- Shopify: a Dev Dashboard app with client credentials (token valid 24 h) was enough for `orderCreate`, `refundCreate`, `themeDuplicate` and `themeFilesUpsert` (no `ACCESS_DENIED` was seen on the theme API). Add-on products (shipping protection) must not be marked as needing shipping: the Worker copies `requiresShipping` from the variant.
- Cloudflare: `wrangler pages project create --force` (recent wrangler delegates to Workers otherwise). Pages static files ignore `.well-known`, so the Apple Pay file is served by the Worker. The Pages custom domain can be added through the API; the DNS record cannot with wrangler's login.
- Not automated: market shipping origins (a country shows "sold out" until each market option has a shipping location), Whop payouts (identity check, IBAN, tax details), the Whop sandbox (not used in the reference install).

## Undo

Two independent switches: remove the render line from `layout/theme.liquid` (the shop falls back to Shopify's checkout) and `npx github:tao-clstr/sidecart rollback` (previous Worker version).
