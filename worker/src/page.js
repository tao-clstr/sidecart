// Plain payment page: the order summary returned by /api/session plus the Whop embedded checkout. Neutral by design:
// the only brand element is BRAND_NAME (text). Style it by editing CSS below.
const CSS = `
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#111;font:16px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
header{border-bottom:1px solid #e6e6e6}
.bar,main{max-width:1060px;margin:0 auto;padding:0 20px}
.bar{display:flex;align-items:center;justify-content:space-between;height:64px}
.name{font-weight:700;font-size:20px}
a{color:inherit}
.bar a{font-size:14px;color:#555}
main{padding-top:24px;padding-bottom:64px}
h1{font-size:22px;line-height:1.25;margin:0 0 16px}
.grid{display:grid;gap:24px}
.grid>*{min-width:0}
.summary{background:#f5f5f5;border-radius:14px;padding:20px;align-self:start}
#lines{list-style:none;margin:0;padding:0}
#lines li{display:grid;grid-template-columns:56px minmax(0,1fr) auto;gap:12px;align-items:center;padding:8px 0}
#lines img,#lines .ph{width:56px;height:56px;border-radius:10px;object-fit:cover;background:#e6e6e6;display:block}
#lines b{display:block;font-weight:600;line-height:1.3}
#lines small{color:#555;font-size:14px}
.row{display:flex;justify-content:space-between;padding:6px 0}
.sum{border-top:1px solid #dcdcdc;margin-top:8px;padding-top:8px}
#total{font-weight:700;font-size:18px}
#status:empty{display:none}
#status{margin:0 0 16px;color:#555}
#checkout,#checkout iframe{width:100%;max-width:100%}
@media(min-width:900px){.grid{grid-template-columns:minmax(0,1fr) 360px;gap:48px}.summary{order:2}main{padding-top:40px}}
`;
const attr = (s) => String(s).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
const validPixel = (id) => /^\d{5,20}$/.test(String(id || "").trim());

const shell = (body, { brand, shopUrl, pixelId }) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${brand ? "Checkout | " + attr(brand) : "Checkout"}</title><style>${CSS}</style>${pixel(pixelId)}</head>
<body><header><div class="bar"><span class="name">${attr(brand || "")}</span>${/^https:\/\//.test(shopUrl || "") ? `<a href="${attr(shopUrl)}/cart">Back to cart</a>` : ""}</div></header>${body}</body></html>`;

// Meta pixel of the payment page: loaded only when the shop passed the marketing consent (mk=1), remembered for /return.
// Browser Purchase: same eventID as the Worker's CAPI Purchase (the Whop payment id), once per payment.
const pixel = (id) => (validPixel(id) ? `<script>
window.sidecartPixel = (function () {
  var q = new URLSearchParams(location.search), on = q.get("mk") === "1";
  try { if (q.get("mk")) sessionStorage.setItem("sidecart_mk", q.get("mk")); else on = sessionStorage.getItem("sidecart_mk") === "1"; } catch (e) {}
  var uid = function (n) { return n + "." + Date.now().toString(36) + "." + Math.random().toString(36).slice(2, 10); };
  if (!on) return { on: false, track: function () {}, purchase: function () {} };
  !function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version="2.0";n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,"script","https://connect.facebook.net/en_US/fbevents.js");
  fbq("init", "${String(id).trim()}");
  fbq("track", "PageView", {}, { eventID: uid("pv") });
  function track(name, data, eventID) { fbq("track", name, data || {}, { eventID: eventID || uid(name) }); }
  function purchase(paymentId) {
    if (!/^pay_[A-Za-z0-9]{1,40}$/.test(paymentId || "")) return;
    try {
      if (localStorage.getItem("sidecart_purchase_" + paymentId)) return;
      var o = JSON.parse(sessionStorage.getItem("sidecart_order") || "null");
      if (!o) return;
      localStorage.setItem("sidecart_purchase_" + paymentId, "1");
      track("Purchase", o, paymentId);
    } catch (e) {}
  }
  return { on: true, track: track, purchase: purchase };
})();
</script>` : "");

// Shown only after a confirmed payment (Whop status=succeeded on /return, onComplete result "payment" on the checkout page).
// The cart lives on the shop domain: the shop snippet empties it when it sees sidecart_paid=1.
const continueLink = (shopUrl) => (/^https:\/\//.test(shopUrl || "") ? `<p id="continue" hidden><a href="${attr(String(shopUrl).replace(/\/+$/, ""))}/?sidecart_paid=1">Continue shopping</a></p>` : "");

export const checkoutPage = (cfg = {}) => shell(`
<main>
<h1>Checkout</h1>
<div class="grid">
<aside class="summary" id="summary" hidden aria-label="Order summary"><ul id="lines"></ul><div class="sum"><div class="row"><span>Shipping</span><span id="shipping"></span></div><div class="row" id="total"><span>Total</span><span id="amount"></span></div></div></aside>
<section><p id="status" role="status">Loading</p>${continueLink(cfg.shopUrl)}<div id="checkout"></div></section>
</div>
</main>
<script src="https://cdn.whop.com/elements/amber/elements.js" data-whop-elements></script>
<script type="module">
const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);
const cart = (q.get("cart") || "").split(",").filter(Boolean).map((p) => { const [v, n] = p.split(":"); return { variant_id: v, quantity: Number(n) }; });
const utm = {};
for (const [k, v] of q) if (k.startsWith("utm_")) utm[k] = v;
// Meta context passed by the shop (fbp, fbc, eid, mk), domain cookies as a fallback
const cookie = (n) => (document.cookie.match("(?:^|; )" + n + "=([^;]*)") || [])[1] || "";
const fb = { fbp: q.get("fbp") || cookie("_fbp"), fbc: q.get("fbc") || cookie("_fbc"), eid: q.get("eid") || "", mk: q.get("mk") || "", tb: q.get("tb") || undefined };
// Buyer source (first and last visit, browser), set by the shop snippet in the vs parameter
let src; try { src = JSON.parse(q.get("vs") || "null") || undefined; } catch {}
const px = window.sidecartPixel || { track() {}, purchase() {} };
// amounts arrive in minor units; exp = decimals of the currency (0 for JPY, 3 for KWD), sent by the Worker
let exp = 2;
const major = (c) => c / Math.pow(10, exp);
const money = (c, currency) => new Intl.NumberFormat("en", { style: "currency", currency }).format(major(c));
try {
  const res = await fetch("/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cart, utm, src, country: q.get("country") || undefined, ...fb }) });
  const s = await res.json();
  if (!res.ok) throw new Error(s.error);
  exp = Number.isInteger(s.exponent) ? s.exponent : 2;
  const el = (tag, text) => { const n = document.createElement(tag); if (text) n.textContent = text; return n; };
  for (const l of s.lines) {
    const li = el("li"), mid = el("div");
    let pic = el("span"); pic.className = "ph";
    if (l.image) { pic = el("img"); pic.src = l.image; pic.alt = ""; }
    mid.append(el("b", l.title), el("small", (l.variant ? l.variant + ", " : "") + "Qty " + l.quantity));
    li.append(pic, mid, el("span", money(l.unit_cents * l.quantity, s.currency)));
    $("lines").append(li);
  }
  $("shipping").textContent = s.shipping_cents ? money(s.shipping_cents, s.currency) : "Free";
  $("amount").textContent = money(s.total_cents, s.currency);
  $("summary").hidden = false;
  try { sessionStorage.setItem("sidecart_order", JSON.stringify({ value: major(s.total_cents), currency: s.currency, content_type: "product", content_ids: s.lines.map((l) => String(l.variant_id)), num_items: s.lines.reduce((n, l) => n + l.quantity, 0) })); } catch {}
  const whop = window.WhopElements(s.environment === "sandbox" ? { environment: "sandbox" } : {});
  const checkout = whop.checkout.create({
    checkoutConfiguration: s.checkoutConfiguration,
    returnUrl: s.returnUrl,
    onComplete: (c) => {
      if (c.result === "payment") {
        $("status").textContent = "Payment received. A receipt is on its way to your email.";
        const k = $("continue");
        if (k) { k.hidden = false; setTimeout(() => location.assign(k.querySelector("a").href), 6000); } // shop cart is emptied there
      }
      try { const m = /"(pay_[A-Za-z0-9]{1,40})"/.exec(JSON.stringify(c)); if (m) px.purchase(m[1]); } catch {}
    },
  });
  checkout.create("checkout").mount("#checkout");
  $("status").textContent = "";
} catch (e) {
  $("status").textContent = "The checkout could not be loaded. Nothing was charged. Please reload the page.";
}
</script>`, cfg);

// Display only: the order comes from the webhook, never from this page.
export const returnPage = (cfg = {}) => shell(`
<main>
<p id="status" role="status">Your payment is still being processed. You will be emailed once it is confirmed.</p>
${/^https:\/\//.test(cfg.shopUrl || "") ? `<p id="back"><a href="${attr(cfg.shopUrl)}">Back to the shop</a></p>` : ""}
${continueLink(cfg.shopUrl)}
</main>
<script>
var s = new URLSearchParams(location.search).get("status");
if (s === "succeeded") {
  document.getElementById("status").textContent = "Payment received. A receipt is on its way to your email.";
  var k = document.getElementById("continue");
  if (k) { k.hidden = false; var b = document.getElementById("back"); if (b) b.hidden = true; setTimeout(function () { location.assign(k.querySelector("a").href); }, 6000); }
}
if (s === "failed" || s === "canceled") document.getElementById("status").textContent = "The payment did not go through. Please return to the shop to try again.";
if (s !== "failed" && s !== "canceled" && window.sidecartPixel) new URLSearchParams(location.search).forEach(function (v) { if (/^pay_[A-Za-z0-9]{1,40}$/.test(v)) window.sidecartPixel.purchase(v); });
</script>`, cfg);
