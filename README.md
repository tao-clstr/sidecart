<p align="center">
  <img alt="sidecart banner: a 1970s risograph race poster of a motorcycle with a shopping-cart sidecar riding between the words SIDE and CART, with the lines &quot;Swap Shopify's checkout for Whop in one command&quot; and &quot;npx sidecart setup&quot;" src="docs/sidecart-banner.png" width="100%">
</p>

# sidecart

**Take Shopify payments through Whop, on Cloudflare's free plan.**

sidecart is a free, open source **Whop checkout Shopify** setup: one command installs a Cloudflare Worker and a theme snippet so your store's Checkout button opens an embedded Whop payment page, and every paid Whop payment becomes a paid order in Shopify. Use it to **replace Shopify Payments** with Whop Payments while products, stock and orders stay in Shopify. It is a self-hosted **Lasso alternative** (and CrispCheckout alternative): no monthly fee, no percentage on your sales, everything runs in your own Cloudflare account.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/tao-clstr/sidecart/actions/workflows/ci.yml/badge.svg)](https://github.com/tao-clstr/sidecart/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/tao-clstr/sidecart?style=flat)](https://github.com/tao-clstr/sidecart/stargazers)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Commands](#commands) · [Options](#options) · [Compared](#compared-with-lasso-and-crispcheckout) · [Security](#security--privacy) · [FAQ](#faq) · [Troubleshooting](#troubleshooting)

<!-- Demo GIF: record a real test purchase (cart -> Whop payment page -> paid Shopify order) and place it here once it exists. -->

## Quick start

```bash
npx github:tao-clstr/sidecart setup
```

That is the whole install. `setup` walks you through it, and it is safe to preview first with `--dry-run` (prints every call, executes nothing).

**What setup does**

1. Checks your Shopify shop and its currency.
2. Creates a Cloudflare KV namespace and a Durable Object binding, then deploys the Worker (default name `sidecart-<shop>`).
3. Sets the Worker secrets (Whop API key, webhook secret, Shopify app credentials).
4. Creates the Whop webhook that points to the Worker.
5. Picks the theme (an unpublished one; if there is none it duplicates your live theme as an unpublished copy, after a yes), backs up its files, then adds the checkout snippet to a theme (the render line goes in `layout/theme.liquid`). Shopify only allows theme file changes by API for apps with an exemption: if the API answers `ACCESS_DENIED`, setup does not fail, it prints the manual steps (paste the snippet file, add the render line) for you to do in the theme editor.
6. Runs a health check and saves a local state file, so `status`, `uninstall` and `rollback` know what was installed.

It runs in **live mode** by default, as the install it was modelled on did: real Whop key, but the checkout button goes into an unpublished theme copy that only you can open, so nobody pays by accident. It needs `--shipping` (`0` is free) and, without a terminal, `--yes`. `--mode test` (Whop sandbox) exists but is not verified in real use.

**What you provide**

| You provide | Where it comes from |
|---|---|
| Cloudflare login | `wrangler` opens a browser the first time (or set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`) |
| Whop API key | One key, made once with every right, because Whop emails a 6-digit code at each key change. Whop dashboard > Developer > API keys (`whop.com/dashboard/biz_.../developer/`) > "Custom" mode, with: checkout configurations (read, create), developer settings (read), webhooks (manage), payments (read, manage, receive changes), plans (read, create, update), products (read, create, update), refunds (receive changes), and Domain (read, manage) if you want Apple Pay. Whop emails a 6-digit code to create or edit a key: the one gesture nobody can do for you. Also copy your `biz_...` id from the dashboard address (`whop.com/dashboard/biz_.../`). |
| Shopify app | Create an app in the Shopify Dev Dashboard (apps can no longer be created in the store admin) with read access to products and discounts and write access to orders and themes, install it on your shop, then copy its client id and client secret. The app and the shop must belong to the same Shopify organization. |

Requirements: Node 20 or newer, a free Cloudflare account, a Whop business with Whop Payments, a Shopify store.

## How it works

```mermaid
sequenceDiagram
    participant B as Buyer
    participant T as Shopify theme snippet
    participant P as Payment page (Worker)
    participant W as Worker
    participant H as Whop
    participant S as Shopify
    B->>T: clicks Checkout
    T->>P: variant ids + quantities only (no price)
    P->>W: POST /api/session
    W->>S: read real prices (Admin API)
    W->>H: create one-time plan + checkout configuration
    P->>B: embedded Whop checkout
    B->>H: pays
    H->>W: webhook payment.succeeded (signed)
    W->>S: create PAID order, decrement stock
```

The same flow as text:

```
Checkout click -> theme snippet -> payment page -> Worker -> Whop -> webhook -> paid Shopify order
   (cart.js)      (ids + qty)     (summary +       (reads    (card,     (signed,   (tagged, stock
                                   Whop form)       prices)   Apple Pay)  verified)   decremented)
```

- The link carries only variant ids, quantities, country and UTMs. **No price travels from the browser.** The Worker reads prices from Shopify.
- The Worker creates a hidden one-time Whop plan for the exact total, then the page mounts Whop's embedded checkout.
- On `payment.succeeded` the Worker checks the signature, the business, the session and the amount, then creates the paid Shopify order. Refunds recorded in Whop are mirrored on the order.
- One Durable Object per session and per payment prevents duplicate orders when a webhook is delivered twice.

More detail in [docs/how-it-works.md](docs/how-it-works.md).

## Commands

```bash
npx github:tao-clstr/sidecart setup       # install or update
npx github:tao-clstr/sidecart status      # what is installed, health check, last webhook state
npx github:tao-clstr/sidecart uninstall   # remove the snippet and the Worker, restore backups
npx github:tao-clstr/sidecart rollback    # go back to the previous Worker version
npx github:tao-clstr/sidecart test-buy    # arm ONE 15-minute test payment (charges the Whop minimum), prints the preview link
npx github:tao-clstr/sidecart test-buy --refund   # refund the last test payment through Whop, check Shopify recorded it
npx github:tao-clstr/sidecart --help
```

Flags (all commands unless noted):

| Flag | Meaning |
|---|---|
| `--dry-run` | Print every call (method, URL or command, redacted body). Execute nothing, write nothing. |
| `--yes`, `--non-interactive` | No prompts: read answers from flags and environment variables. |
| `--mode live\|test` | Live payments (default) or the Whop sandbox (not verified in real use). |
| `--currency EUR` | Shop currency; checked against Shopify. |
| `--markets "US:USD,GB:GBP"` | Countries that pay in their own currency. Others pay in the shop currency (Whop adaptive pricing). |
| `--apple-pay <domain>` | Register the domain for Apple Pay. |
| `--pay-domain pay.example.com` | Custom domain for the Worker (the domain's zone must be on Cloudflare). Without it, a Cloudflare Pages relay plus a manual CNAME is used. |
| `--meta-pixel <id>` / `--meta-token <token>` | Meta pixel and Conversions API server events. |
| `--shipping <amount>` | Flat shipping added to every order. `0` means free; it must be written explicitly in live mode. |
| `--worker-name <name>` | Worker name (default `sidecart-<shop>`). |
| `--theme <id\|main>` | Theme to install on. Use an unpublished theme first. |
| `--json` | Machine-readable output. |

Environment variables for `--yes`: `WHOP_API_KEY`, `SHOPIFY_STORE`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`. State lives in `~/.config/sidecart/<shop>.json` (override with `PKG_STATE_DIR`) and holds no secrets.

## Options

- **Currency and markets.** The shop currency is the default. `--markets "US:USD,GB:GBP"` lets listed countries pay in their currency; every other country is charged in the shop currency with Whop adaptive pricing.
- **Apple Pay.** The Worker serves Apple's verification file (fetched from Whop). Setup registers the domain with Whop (`POST /domains`), asks Whop to check it (`POST /domains/<id>/check`) and waits until its Apple Pay state is `ready`. Register the host that serves the payment page (`pay.<your domain>` or the Worker address), never the shop's own domain: Shopify serves its own Apple file there, so Whop cannot verify it. Apple Pay cannot be tested in the Whop sandbox.
- **Meta Conversions API.** With `--meta-pixel` and `--meta-token`, the Worker sends one hashed `Purchase` event per order, only when the buyer consented, deduplicated by the Whop payment id. A failure never blocks the order.
- **Test purchase.** `npx github:tao-clstr/sidecart test-buy` writes a random token (hashed, 15 minutes) to KV and prints your unpublished theme preview with it. A session opened with a valid token charges the Whop minimum (1.00 in the currency) instead of the cart total, and the Shopify order is tagged `sidecart-test` (products at 0 so stock moves, one "Sidecart test charge" line, no Meta event). The Worker checks the token on the server: without a valid one the price always comes from Shopify, and a wrong or expired token is refused, not ignored. After the paid webhook the token is burnt. `test-buy --refund` refunds the newest paid test payment through `POST /payments/<id>/refund` (the key needs Payments: manage) and waits for the refund to show on the Shopify order. This is what the reference install did with a temporary discount code, made safe.
- **Test and live.** `--mode test` uses Whop sandbox keys. Orders are still written to your shop, so use a draft shop or tag and delete test orders.
- **Shipping.** One flat amount, set at install time.
- **Which products.** All active products by default; restrict to a list in the Worker config (`SHOPIFY_PRODUCT_ID`).

## Compared with Lasso and CrispCheckout

| | sidecart | Lasso | CrispCheckout |
|---|---|---|---|
| Price | $0 plus Cloudflare free plan (Whop's own payment fees apply) | $149/mo billed annually or $199/mo billed monthly, plus 1 % per transaction | $99/mo (Standard) or $199/mo (Pro), plus a usage fee: 1 % up to $50k, 0.75 % from $50k, 0.5 % from $250k (0.5 %-1 %) |
| Open source | Yes (MIT) | Not stated | Not stated |
| Hosted by | Your Cloudflare account | Lasso | Not stated |
| Setup | `npx github:tao-clstr/sidecart setup`, plus your Cloudflare login, Whop API key and Shopify app | 5 steps: connect Shopify, set up store, connect Whop, wait for store review, add the Lasso script to a copy of the theme | 6 steps: sign up, connect Shopify, connect Whop, design in the builder, add one script tag, optional custom domain |
| Payment processor | Whop | Whop | Whop |

Sources: lassocommerce.com/pricing and Lasso's help article "How Lasso, Shopify, and Whop work together"; crispcheckout.com. All read 2026-12-17; check their pricing pages before deciding. Whop's own processing fees are separate from all three.

## Security & privacy

- **What runs where.** The Worker, KV namespace and Durable Objects live in your Cloudflare account. Nothing is hosted for you and nothing is sent to the maintainers.
- **Secrets.** The Whop API key, webhook secret, Shopify credentials and optional Meta token are stored as Cloudflare Worker secrets (`wrangler secret put`). They are never written to the state file, the theme or the repo. Without them the Worker answers 503.
- **No prices from the browser.** The payment link carries variant ids and quantities. The Worker re-reads prices from Shopify and recomputes the total on every session.
- **Webhooks are verified.** Standard Webhooks signature (HMAC-SHA256 on the raw body, 5-minute replay window) and the Whop business id. An order is created only if the payment amount equals the session total.
- **Data sent elsewhere.** Whop receives the cart total, buyer details and the checkout metadata. Shopify receives the order. Meta receives hashed purchase events only if you configured it and the buyer consented.
- **Reversible.** Theme files are backed up before any change, and `uninstall` and `rollback` undo both halves independently.

See [SECURITY.md](SECURITY.md) to report a vulnerability.

## FAQ

**How do I add Whop checkout to Shopify?**
Run `npx github:tao-clstr/sidecart setup`. It deploys a Cloudflare Worker, creates the Whop webhook and adds a snippet to your theme so the Checkout button opens the Whop payment page.

**Is it free?**
The software is MIT licensed and free. It runs on Cloudflare's free plan; Whop's payment fees still apply.

**Does it work with Apple Pay?**
Yes, on a domain registered for it (`--apple-pay <domain>`): the Worker serves Apple's verification file and setup waits for Whop to report `ready`. Apple Pay is not available in Whop's sandbox, so it cannot be tested in test mode.

**What does it cost on Cloudflare?**
It is designed for the free plan (one Worker, one KV namespace, SQLite Durable Objects). Cloudflare lists the Workers free plan at 100,000 requests per day (checked 2026-12-17); compare that with your traffic.

**How do I undo it?**
`npx github:tao-clstr/sidecart uninstall` removes the snippet and restores your backed-up theme files. Removing the render line from `layout/theme.liquid` alone is enough to get Shopify's checkout back instantly. `rollback` reverts the Worker to its previous version.

**Does it work on every Shopify plan?**
It has not been verified on every plan. It needs a theme you can edit and a Dev Dashboard app in the same Shopify organization as the shop. If Shopify refuses the theme change by API, setup prints the two manual steps. Try it on an unpublished theme first.

**How is it different from Lasso / CrispCheckout?**
Same job, different model: this one is open source and runs in your own Cloudflare account, with no subscription and no percentage on sales. See the [table](#compared-with-lasso-and-crispcheckout).

**Is my data sent anywhere?**
Only to the services that do the job: Whop (payment), Shopify (order), Cloudflare (hosting) and Meta (only if you enable it and the buyer consented). Nothing goes to the maintainers.

**How do I test without real money?**
Run setup with `--mode test`, which uses Whop's sandbox keys and test cards (Apple Pay is not available there; the sandbox path has not been exercised on a real install). The install this tool was modelled on skipped the sandbox: it used the live key against an unpublished theme copy, paid a real order at about -97 % through a temporary server-side discount it removed afterwards (sidecart ships that as `test-buy`, behind a token), then by Apple Pay, and refunded both from Whop. Setup prints the checklist at the end (`test-buy`, order check, `test-buy --refund`, Apple Pay with the email typed first) and checks, before deploying anything, that the key can read products, payments, webhooks and domains (a missing right stops it with the list to tick). Either way, orders are created in your shop, so use a development store or tag and delete them.

## Troubleshooting

| Symptom | Meaning and fix |
|---|---|
| Webhook `401` | Signature or timestamp invalid. The webhook secret in Cloudflare does not match Whop's, or the clock is off. Re-run `setup`. |
| Webhook `403` | The event belongs to another Whop business. Check the company id. |
| Webhook `422` | Unknown session or the paid amount differs from the session total (for example a Whop promo code). Money may have been taken without an order: read the delivery in Whop and create the order by hand. |
| Webhook `409` | A refund arrived before its order exists. Whop retries; check again later. |
| Webhook `503` | Secrets missing or Shopify unavailable. Whop retries. Check `status` and `GET /api/health`. |
| Setup says `ACCESS_DENIED` on the theme | Shopify did not allow the API theme change for this app. Not an error: paste `theme/snippets/sidecart-checkout.liquid` into the theme and add the render line before `</body>` in `layout/theme.liquid`. |
| `shop_not_permitted` | The Shopify app and the shop are in different organizations. Create the app in the shop's organization. |
| Snippet does nothing | The payment-page URL in the snippet is empty, the render line is missing in `layout/theme.liquid` (new or duplicated themes need it again), or you are on a theme setup did not touch. |
| `429` on `/cart` after many tests | Shopify rate limits repeated cart requests from one IP. Wait a few minutes. |
| Apple Pay sheet opens, then "This purchase cannot be completed for this buyer" (red circle on the button) | The Email field was empty, so Apple Pay sent the Wallet email and Whop refused it. Type your email first, then tap the Apple Pay button. |
| `403 ... not authorized for the <x> scope` from Whop | The API key lacks that right: edit the key in Whop > Developer (see the rights above). A just-saved right can take a minute. |
| Add to cart says "sold out" outside your home country | Not this tool. Each market's shipping option needs a shipping origin location, and the zone must cover the country (Shopify admin > Settings > Shipping and delivery). |
| Pay host answers `522`, or does not open for a few minutes | The domain is not yet added to the Pages project, or DNS has not propagated. A plain `curl` may also get `403 Verifying your connection` (Cloudflare challenge): judge in a browser. |
| `wrangler` says the Cloudflare dashboard has no such project | The browser is logged in to another Cloudflare account than wrangler. Setup prints the account wrangler uses: open the dashboard in that one. |
| Checkout button in the cart drawer does nothing | Some themes ship that button disabled. Use the cart page, or enable the button in the theme. |
| Apple Pay button absent | The domain is not registered or not `ready` in Whop, or you are testing in an iframe or an unsupported browser. Test on a real iPhone or Safari. |

Do not offer Whop promo codes on the payment page: a discounted payment does not match the session total and no order is created. Only automatic Shopify discounts are re-read.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Run the tests with `npm test`.

## License

[MIT](LICENSE)

---

Not affiliated with Shopify or Whop.
