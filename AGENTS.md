# AGENTS.md

Instructions for AI agents (Claude Code, Codex, Cursor, ...) asked to "add Whop checkout to Shopify", "replace Shopify Payments with Whop" or "install a Lasso alternative".

## What this repo does

`sidecart` installs a Cloudflare Worker and a Shopify theme snippet. The Checkout button opens an embedded Whop payment page; each paid Whop payment becomes a paid Shopify order. Free, open source, runs in the merchant's own Cloudflare account.

## Run it alone: steps

Steps marked [HUMAN] cannot be done by an agent: ask the user, wait, then continue.

1. Check Node: `node --version` must be 20 or newer.
2. [HUMAN] Cloudflare: the user logs in (`npx wrangler login`) or creates an API token and gives you `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Setup prints the account wrangler uses: if the user later opens the Cloudflare dashboard (DNS, Pages), it must be that same account.
3. [HUMAN] Whop: the user creates a company API key in the Whop dashboard (Developer > API keys, "Custom" mode, rights: checkout configurations read and create, developer settings read, webhooks manage, payments read, manage and receive changes (manage = the test refund), plans read, create and update, products read, create and update, refunds receive changes, and Domain read and manage: all of them from the start, Apple Pay or not). Make it ONE key with every right at once: Whop emails a 6-digit code at each key change, only the user can enter it, and the user found that painful. Setup prints the list and the link `whop.com/dashboard/<biz_id>/developer/`, then probes the read rights before deploying anything and stops with the list if one is missing. Give `WHOP_API_KEY` and `WHOP_COMPANY_ID` (the `biz_...` id in the address of the Whop dashboard). Tell the user not to paste the key into a chat: write it to an env file. A write right setup cannot probe may still show up later as `not authorized for the <x> scope`: that costs one more code.
   The Whop business itself (dashboard > create a business) and the hidden product (`setup` creates it) need nothing else. Whop payouts need an identity check (KYC), IBAN and tax details, but not to take the first payments: leave them to the user, they block nothing in setup.
4. [HUMAN] Shopify: the user creates an app in the Shopify Dev Dashboard (apps can no longer be created in the store admin; read products and discounts, write orders and themes; the app and the shop must be in the same Shopify organization), installs it on the shop, and gives you `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET`, plus the shop domain `SHOPIFY_STORE` (my-shop.myshopify.com).
5. Export the variables in the shell. Never print or log their values.
6. Preview, executes nothing: `npx github:tao-clstr/sidecart setup --yes --shipping 0 --dry-run`
7. Install (live mode is the default; it needs `--shipping`, `0` means free): `npx github:tao-clstr/sidecart setup --yes --shipping 0 --theme <unpublished theme id>`. `--mode test` (Whop sandbox) exists but is not verified in real use.
   With no unpublished theme, setup duplicates the live theme as an unpublished copy (asks, or `--yes`). Optional flags: `--currency EUR`, `--markets "US:USD,GB:GBP"`, `--apple-pay <domain>`, `--pay-domain pay.example.com`, `--meta-pixel <id>`, `--meta-token <token>`, `--shipping <amount>`, `--worker-name <name>`.
   If setup prints that the theme API answered `ACCESS_DENIED`, it is not a failure: [HUMAN] paste the snippet and add the render line in `layout/theme.liquid` as printed.
8. Verify: `npx github:tao-clstr/sidecart status`, then `GET https://<worker-url>/api/health` must answer healthy.
   With `--pay-domain` on a host outside Cloudflare, setup deploys the Pages relay, adds the domain to it through the API and prints one [HUMAN] step: the CNAME at the DNS provider.
9. Run `npx github:tao-clstr/sidecart test-buy`: it prints the preview link carrying a single-payment, 15-minute test token. [HUMAN] The user opens it, adds a product, clicks Checkout and pays by card: the charge is the Whop minimum and the order is tagged `sidecart-test` (Worker-verified token; never offer a Whop promo code instead). Then `npx github:tao-clstr/sidecart test-buy --refund` refunds it through Whop and checks Shopify recorded the refund. The user places a test order on the theme preview (`/?preview_theme_id=<id>`) and checks the paid order in Shopify. In the sandbox Apple Pay does not exist. The reference install tested live instead: smallest real amount by card, then by Apple Pay on an iPhone (type the email in the Email field first, or Whop answers "This purchase cannot be completed for this buyer"), then a refund from Whop, which must show on the Shopify order.
10. Put it on the live theme only when the user says so: publish the tested copy, or `npx github:tao-clstr/sidecart setup --yes --shipping 0 --theme main`.

## Rules for agents

- Use `--dry-run` before any real run.
- Use an unpublished theme first; touch the live theme only on the user's explicit go.
- Do not offer Whop promo codes on the payment page (the order would not be created).
- Do not paste secrets into files or commits; the CLI stores them as Cloudflare Worker secrets.

## Verify and undo

- Status: `npx github:tao-clstr/sidecart status`; health: `GET /api/health` on the Worker URL.
- Previous Worker version: `npx github:tao-clstr/sidecart rollback`.
- Remove everything and restore theme backups: `npx github:tao-clstr/sidecart uninstall`.
- Fastest switch-off: remove the render line of the snippet from `layout/theme.liquid`.

## Working on this repo

- `npm test` (worker and cli tests, no network: `fetch` is mocked). Node 20 and 22.
- Layout: `cli/` (CLI), `worker/` (Cloudflare Worker), `relay/` (optional Pages relay), `theme/` (Liquid snippets), `test/`.
- Never add a runtime dependency without a reason; never make a network write in tests.

Not affiliated with Shopify or Whop.
