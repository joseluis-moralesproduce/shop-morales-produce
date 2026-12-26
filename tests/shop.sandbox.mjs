// Shop API, product pages and checkout against the Square Sandbox. Deletes the checkout links it makes.
import { caller, ok, done, ASSETS, allow, square } from "./lib.mjs";

const env = { ASSETS, SQUARE_TOKEN_SANDBOX: "proxy-injected", CHECKOUT_LIMIT: allow };
const call = caller(env);

let r = await call("/api/shop/products");
const data = await r.json();
ok("products: ready with at least one live product", r.status === 200 && data.ready && data.products.length > 0, JSON.stringify(data).slice(0, 200));
const p = data.products.find((x) => x.variations.some((v) => v.stock > 0)) || data.products[0];
const v = p.variations.find((x) => x.stock > 0) || p.variations[0];
ok("a product has a link name, price and stock", p.slug && v.price_cents > 0 && typeof v.stock === "number");

// Product pages
const en = await (await call(`/shop/${p.slug}/`)).text();
const es = await (await call(`/es/shop/${p.slug}/`)).text();
const has = (html, re) => re.test(html);
ok("English product page: title, canonical, Add to Cart hook", has(en, new RegExp(`<title>[^<]*\\| Fresh For Less Shop`)) && has(en, new RegExp(`rel="canonical" href="[^"]*/shop/${p.slug}/"`)) && has(en, /data-add|data-buy/));
ok("Spanish product page: lang, title, canonical, labels", has(es, /<html lang="es"/) && has(es, /\| Tienda Fresh For Less/) && has(es, new RegExp(`rel="canonical" href="[^"]*/es/shop/${p.slug}/"`)) && has(es, /Regresar a la Tienda/) && has(es, /Ruta de navegación/));
for (const [name, html] of [["English", en], ["Spanish", es]]) {
  ok(`${name} product page: hreflang to both versions`, has(html, new RegExp(`hreflang="en" href="[^"]*/shop/${p.slug}/"`)) && has(html, new RegExp(`hreflang="es" href="[^"]*/es/shop/${p.slug}/"`)));
}
ok("language switch goes to the same product", has(en, new RegExp(`<a href="/es/shop/${p.slug}/" lang="es"`)) && has(es, new RegExp(`<a href="/shop/${p.slug}/" lang="en"`)));
const ld = JSON.parse(es.match(/<script type="application\/ld\+json">\s*(\{\s*"@context": "https:\/\/schema.org",\s*"@type": "Product"[\s\S]*?)<\/script>/)[1]);
ok("Spanish page's Product JSON-LD: offer URL, return policy", ld.offers[0].url.endsWith(`/es/shop/${p.slug}/`) && ld.offers[0].hasMerchantReturnPolicy);
r = await call(`/es/shop/${p.slug}`);
ok("missing slash: 301 staying in Spanish", r.status === 301 && r.headers.get("Location").endsWith(`/es/shop/${p.slug}/`));
r = await call("/es/shop/no-such-product/");
ok("unknown product: 404", r.status === 404);
for (const path of ["/shop/", "/es/shop/", "/es/shop/thanks/"]) {
  r = await call(path);
  ok(`static ${path} passes through`, r.status === 200);
}
const sitemap = await (await call("/sitemap.xml")).text();
ok("sitemap lists both product pages", sitemap.includes(`/shop/${p.slug}/</loc>`) && sitemap.includes(`/es/shop/${p.slug}/</loc>`));

// Checkout
const checkout = (body, headers = {}) => call("/api/shop/checkout", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers } });
r = await checkout({ items: [], delivery: "pickup", lang: "es" });
ok("empty cart refused (Spanish)", r.status === 400 && /carrito/.test((await r.json()).error));
r = await checkout({ items: [{ variation_id: v.id, quantity: 1 }], delivery: null, lang: "es" });
ok("no delivery choice (Spanish)", r.status === 400 && (await r.json()).error === "Por favor elija envío o recoger en la tienda.");
r = await checkout({ items: [{ variation_id: v.id, quantity: 1 }], delivery: null });
ok("no delivery choice (English)", r.status === 400 && /choose shipping or store pickup/i.test((await r.json()).error));
r = await checkout({ items: [{ variation_id: v.id, quantity: 100000 }], delivery: "pickup" });
ok("more than in stock refused", r.status === 409 || r.status === 400);

const links = [];
async function made(lang) {
  const res = await checkout({ items: [{ variation_id: v.id, quantity: 1, price_cents: 1 }], delivery: "pickup", lang });
  const d = await res.json();
  const list = (await square("/online-checkout/payment-links?limit=50")).payment_links || [];
  const link = list.find((l) => l.url === d.url);
  if (link) links.push(link.id);
  const order = link ? (await square(`/orders/${link.order_id}`)).order : null;
  return { status: res.status, d, link, order };
}
const sp = await made("es");
ok("Spanish checkout: link made, back to /es/shop/thanks/", sp.status === 200 && sp.link && sp.link.checkout_options.redirect_url.endsWith("/es/shop/thanks/"));
ok("Spanish order: website source, WEB- reference, tagged lang=es", sp.order && sp.order.source.name === "Fresh For Less website" && /^WEB-/.test(sp.order.reference_id) && sp.order.metadata && sp.order.metadata.lang === "es");
ok("a price sent by the browser is ignored", sp.order && Number(sp.order.total_money.amount) === v.price_cents);
const enr = await made("en");
ok("English checkout: back to /shop/thanks/, no lang tag", enr.link && /\/shop\/thanks\/$/.test(enr.link.checkout_options.redirect_url) && !enr.link.checkout_options.redirect_url.includes("/es/") && !(enr.order.metadata || {}).lang);

for (const id of links) await square(`/online-checkout/payment-links/${id}`, { method: "DELETE" });
const left = ((await square("/online-checkout/payment-links?limit=50")).payment_links || []).filter((l) => links.includes(l.id));
ok("test checkout links deleted", left.length === 0);
done();
