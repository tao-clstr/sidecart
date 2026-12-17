# Security policy

## Reporting a vulnerability

Please report privately: use GitHub's "Report a vulnerability" (private security advisory) on this repository. Do not open a public issue.

Include what you found, how to reproduce it, and the impact. You will get an answer as soon as a maintainer can read it.

## Scope

In scope: the Worker (session and webhook routes, signature verification, amount checks, duplicate protection), the CLI (handling of secrets and local state), the theme snippet and the Pages relay.

Examples that matter most: a way to pay less than the real total, to create an order without a matching payment, to replay or forge a webhook, or to read a secret.

## Design notes

- Secrets (Whop API key, webhook secret, Shopify credentials, Meta token) are stored as Cloudflare Worker secrets and never written to the CLI state file.
- The browser never sends a price; the Worker re-reads prices from Shopify.
- Webhooks are verified (HMAC-SHA256 on the raw body, replay window, business id), and the paid amount must equal the session total.

## Supported versions

Only the latest released version receives fixes.
