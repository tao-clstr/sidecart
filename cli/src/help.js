export const HELP = `sidecart: free open source Whop checkout for Shopify, running on the Cloudflare free plan.

Usage
  sidecart <command> [flags]

Commands
  setup       Deploy the Worker, create the Whop webhook, install the theme snippet. Safe to run again.
  status      Show the saved setup and check the Worker, the Whop webhook, Apple Pay and the theme.
  uninstall   Remove the theme lines, the webhook, the Worker, the KV namespace and the Pages relay. Orders are kept.
  rollback    Roll the Worker back one version (or --version <id>). With --theme: restore the saved theme files.
  test-buy    Arm a 15-minute, single-payment test purchase (charges the Whop minimum); --refund refunds the last one.
  help        This text.

Global flags
  --dry-run             Print every call (method, URL or command, body with secrets masked) and do nothing: no network, no process, no file.
  --yes, -y             Never ask: read answers from flags and environment variables, and confirm destructive steps.
  --non-interactive     Same as --yes for prompts (does not confirm live mode or uninstall).
  --json                Machine-readable output (setup summary, status). Progress goes to stderr.
  --verbose             Print each HTTP call and its status.
  --version, --help

Setup flags
  --mode test|live      live (default): real money, what the reference install used; needs --yes when not interactive. test: Whop sandbox, not verified in real use.
  --shop <domain>       my-shop.myshopify.com (or SHOPIFY_STORE)
  --currency EUR        Must equal the shop currency (read from Shopify when omitted).
  --markets "US:USD,GB:GBP"   Per-country currencies; other countries pay in the shop currency (Whop adaptive pricing).
  --shipping 5.00       Shipping charged at checkout in shop currency; 0 is free. Required in live mode.
  --products 123,456    Shopify product ids allowed in the cart (default: every active product).
  --pay-domain pay.example.com   Serve the payment page on your own host: Worker custom domain if the zone is on Cloudflare, else a Pages relay.
  --cloudflare-zone yes|no       Skip the zone lookup and force one of the two routes.
  --apple-pay <domain>  Register the domain with Whop for Apple Pay and Google Pay (live mode only).
  --theme <id|main>     Theme to install into. Default: the only unpublished theme. "main" is the live theme and asks for confirmation.
  --no-theme            Do not touch the theme: write the snippet and the 3 manual steps instead.
  --worker-name <name>  Default: sidecart-<shop>.
  --shop-url <url>      Public storefront URL (default: the shop's primary domain).
  --brand-name, --gateway-name   Text shown on the payment page, and the gateway name written on the Shopify transaction (default Whop).
  --whop-company biz_..., --whop-product prod_...
  --meta-pixel <id>, --meta-token <token>, --meta-test-code <code>   Optional Meta pixel and Conversions API (prefer META_CAPI_TOKEN in the environment).
  --state-dir <dir>     Where the state and the theme backups live (default ~/.config/sidecart, or SIDECART_STATE_DIR / PKG_STATE_DIR).

Environment variables (used by --yes runs; flags win)
  WHOP_API_KEY            Whop API key (sandbox key in test mode)               required
  SHOPIFY_STORE           my-shop.myshopify.com                                  required
  SHOPIFY_CLIENT_ID       Dev Dashboard app client id                            required
  SHOPIFY_CLIENT_SECRET   Dev Dashboard app client secret                        required
  WHOP_COMPANY_ID         biz_...  (looked up through the Whop API when omitted)
  WHOP_PRODUCT_ID         prod_... the hidden product that carries the checkout plans (setup --yes creates it when none exists)
  CLOUDFLARE_API_TOKEN    Non-interactive Cloudflare login (otherwise wrangler login opens a browser)
  CLOUDFLARE_ACCOUNT_ID   If the token can see several accounts
  SHIPPING, SHOP_URL, BRAND_NAME, GATEWAY_NAME, SHOPIFY_PRODUCT_ID, META_PIXEL_ID, META_CAPI_TOKEN, META_TEST_EVENT_CODE

What you do yourself (marked [HUMAN] in the output)
  Log in to Cloudflare once, copy your Whop API key,
  create the Shopify app in the Dev Dashboard (same organization as the store), and add a DNS CNAME if you use a relay.

Examples
  WHOP_API_KEY=... SHOPIFY_STORE=my-shop.myshopify.com SHOPIFY_CLIENT_ID=... SHOPIFY_CLIENT_SECRET=... \\
    WHOP_COMPANY_ID=biz_XXXX WHOP_PRODUCT_ID=prod_XXXX sidecart setup --yes --dry-run
  sidecart status --json
  sidecart rollback
  sidecart uninstall --yes

Not affiliated with Shopify or Whop.
`;
