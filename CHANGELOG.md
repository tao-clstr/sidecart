# Changelog

All notable changes to this project are documented here. Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- `sidecart test-buy` (one-payment, 15-minute, server-verified test token charging the Whop minimum; orders tagged `sidecart-test`, no Meta event) and `test-buy --refund` (Whop refund API, then a check on the Shopify order).
- Cloudflare Worker: session route, signed Whop webhook route, paid Shopify order creation, refund mirroring, duplicate protection, health route.
- Optional Apple Pay domain verification file, Meta Conversions API, several currencies, `pay.<domain>` relay.
- Theme snippet that sends the Checkout click to the payment page.
- CLI: `setup`, `status`, `uninstall`, `rollback`, with `--dry-run` and `--yes`; `setup` can create the hidden Whop product.
- Setup follows a real install: webhook created with `resource_id`; Apple Pay domain registered with `account_id` and re-checked through `POST /domains/<id>/check`; product created with the affiliate program off; Pages project created with `--force` and its custom domain added through the Cloudflare API; unpublished copy of the live theme created when none exists; wrangler's Cloudflare account printed; named hints for a missing Whop key right, an Apple Pay domain on the shop's own host, and the empty-email Apple Pay refusal.
- Zero- and three-decimal currencies (JPY, KRW, KWD...); the Shopify cart is cleared after a confirmed payment.
