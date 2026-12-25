// Product pages (/shop/<website link name>/) and the sitemap's product entries, made from the
// live Website Shop in Square. The header, navigation, footer and cart come from the /shop/ page
// itself, so product pages always match it. Without a connected shop, these paths fall back to the
// normal 404 page and the plain sitemap.

import { storeFor } from "./square.js";
import { loadCatalog } from "./catalog.js";
import { shopReady } from "./api.js";

// Same as _headers, which only covers files served straight from the assets.
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "public, max-age=60",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "SAMEORIGIN",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Strict-Transport-Security": "max-age=31536000",
};

// /shop/<slug>/ in English, /es/shop/<slug>/ in Spanish (same product, the Spanish /es/shop/ page's shell).
const SLUG_PATH = /^(\/es)?\/shop\/([a-z0-9][a-z0-9-]{0,80})\/?$/;
const HEAT_ES = { Mild: "suave", Medium: "medio", Hot: "picoso", "Extra hot": "muy picoso" };

export async function handleShopPath(request, env, ctx) {
  const asset = await env.ASSETS.fetch(request);
  const url = new URL(request.url);
  const m = url.pathname.match(SLUG_PATH);
  if (asset.status !== 404 || !m || (request.method !== "GET" && request.method !== "HEAD")) return asset;

  const store = storeFor(request, env);
  if (!shopReady(store)) return asset;
  let catalog;
  try {
    catalog = await loadCatalog(store, ctx);
  } catch (err) {
    console.error("product page catalog failed", err && err.message);
    return asset;
  }
  const product = catalog.products.find((p) => p.slug === m[2]);
  if (!product) return asset;
  const es = Boolean(m[1]);
  const base = es ? "/es/shop/" : "/shop/";
  if (!url.pathname.endsWith("/")) return Response.redirect(`${url.origin}${base}${product.slug}/`, 301);

  const shell = await env.ASSETS.fetch(new Request(new URL(base, url), { headers: { Accept: "text/html" } }));
  if (!shell.ok) return asset;
  const html = productPage(await shell.text(), product, siteOrigin(store, url), store.shipping, es);
  if (!html) return asset;
  return new Response(request.method === "HEAD" ? null : html, { status: 200, headers: PAGE_HEADERS });
}

export async function handleSitemap(request, env, ctx) {
  const asset = await env.ASSETS.fetch(request);
  const store = storeFor(request, env);
  if (!asset.ok || !shopReady(store)) return asset;
  try {
    const catalog = await loadCatalog(store, ctx);
    const origin = siteOrigin(store, new URL(request.url));
    const xml = await asset.text();
    const extra = catalog.products
      .map((p) => `  <url><loc>${esc(`${origin}/shop/${p.slug}/`)}</loc></url>\n  <url><loc>${esc(`${origin}/es/shop/${p.slug}/`)}</loc></url>\n`)
      .join("");
    const headers = new Headers(asset.headers);
    headers.delete("Content-Length");
    headers.delete("ETag");
    headers.set("Cache-Control", "public, max-age=300");
    return new Response(xml.replace("</urlset>", () => `${extra}</urlset>`), { headers });
  } catch {
    return asset;
  }
}

function productPage(shell, p, origin, shipping, es) {
  const t = (en, sp) => (es ? sp : en);
  const start = shell.indexOf("<main");
  const end = shell.indexOf("</main>");
  if (start < 0 || end < 0) return null;
  let head = shell.slice(0, start);
  const tail = shell.slice(end + "</main>".length);

  const enUrl = `${origin}/shop/${p.slug}/`;
  const esUrl = `${origin}/es/shop/${p.slug}/`;
  const url = es ? esUrl : enUrl;
  const v0 = p.variations[0];
  const title = t(`${p.name} | Fresh For Less Shop - Bernalillo, NM`, `${p.name} | Tienda Fresh For Less - Bernalillo, NM`);
  const summary =
    oneLine(p.description) ||
    t(`${p.name} from Fresh For Less, a family produce market in Bernalillo, NM.`, `${p.name} de Fresh For Less, un mercado familiar de frutas y verduras en Bernalillo, NM.`);
  const description = summary.length > 158 ? `${summary.slice(0, 155).replace(/\s+\S*$/, "")}...` : summary;
  const photo = (im) => `${origin}/api/shop/photo/${im.id}`;
  const firstPhoto = p.images[0] ? photo(p.images[0]) : `${origin}/images/og-share.jpg`;

  head = head
    .replace(/<title>[\s\S]*?<\/title>/, () => `<title>${esc(title)}</title>`)
    .replace(/<meta name="description" content="[^"]*">/, () => `<meta name="description" content="${esc(description)}">`)
    .replace(/<link rel="canonical" href="[^"]*">/, () => `<link rel="canonical" href="${esc(url)}">`)
    // The shell's hreflang links name /shop/ and /es/shop/: point them at this product's two pages.
    .replace(/(<link rel="alternate" hreflang="(?:en|x-default)" href=")[^"]*"/g, (_, a) => `${a}${esc(enUrl)}"`)
    .replace(/(<link rel="alternate" hreflang="es" href=")[^"]*"/, (_, a) => `${a}${esc(esUrl)}"`)
    // The top bar's language switch goes to the same product in the other language.
    .replace(/(<a href=")(?:\/es)?\/shop\/(" lang="(?:en|es)" hreflang="(?:en|es)")/, (_, a, b) => `${a}${es ? "/shop/" : "/es/shop/"}${esc(p.slug)}/${b}`)
    .replace(/<meta property="og:title" content="[^"]*">/, () => `<meta property="og:title" content="${esc(title)}">`)
    .replace(/<meta property="og:description" content="[^"]*">/, () => `<meta property="og:description" content="${esc(description)}">`)
    .replace(/<meta property="og:url" content="[^"]*">/, () => `<meta property="og:url" content="${esc(url)}">`)
    .replace(/<meta property="og:image" content="[^"]*">/, () => `<meta property="og:image" content="${esc(firstPhoto)}">`);

  const ld = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: p.name,
    description: summary,
    image: p.images.map(photo),
    brand: { "@type": "Brand", name: "Fresh For Less" },
    offers: p.variations.map((v) => ({
      "@type": "Offer",
      url,
      sku: v.sku || undefined,
      name: v.name || undefined,
      price: (v.price_cents / 100).toFixed(2),
      priceCurrency: "USD",
      availability: v.stock > 0 ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
      seller: { "@type": "Organization", name: "Morales Produce Co., LLC" },
      hasMerchantReturnPolicy: returnPolicy(origin),
      shippingDetails: p.fulfillment === "ship" && shipping && shipping.available ? shippingDetails(shipping, v.price_cents) : undefined,
    })),
  };
  if (v0.sku && p.variations.length === 1) ld.sku = v0.sku;
  const ldBlock = `  <script type="application/ld+json">\n${JSON.stringify(ld, null, 2).replace(/</g, "\\u003c")}\n  </script>\n`;
  // Swap the /shop/ page's own Product block for this product's.
  const swapped = head.replace(/  <script type="application\/ld\+json">\s*\{\s*"@context": "https:\/\/schema.org",\s*"@type": "Product"[\s\S]*?<\/script>\n/, () => ldBlock);
  head = swapped === head ? head.replace("</head>", () => `${ldBlock}</head>`) : swapped;

  return head + productMain(p, es) + tail;
}

function productMain(p, es) {
  const t = (en, sp) => (es ? sp : en);
  const shop = es ? "/es/shop/" : "/shop/";
  const v0 = p.variations[0];
  const inStock = p.variations.some((v) => v.stock > 0);
  const main = p.images[0];
  const thumbs =
    p.images.length > 1
      ? `<div class="grid grid-cols-4 gap-3">${p.images
          .map(
            (im, i) =>
              `<button type="button" data-thumb="/api/shop/photo/${esc(im.id)}" aria-label="${t("Show photo", "Ver foto")} ${i + 1} ${t("of", "de")} ${p.images.length}" class="rounded-xl overflow-hidden border border-stone-300 focus:ring-2 focus:ring-[#2D5A34] bg-stone-50 h-20"><img src="/api/shop/photo/${esc(im.id)}" alt="" class="w-full h-full object-cover" width="160" height="160" loading="lazy" decoding="async"></button>`,
          )
          .join("")}</div>`
      : "";
  const gallery = main
    ? `<div class="space-y-3">
        <div class="rounded-2xl overflow-hidden border border-stone-200 bg-stone-50 aspect-[4/5]">
          <img data-gallery-main src="/api/shop/photo/${esc(main.id)}" alt="${esc(main.alt || p.name)}" class="w-full h-full object-cover" width="768" height="960" decoding="async">
        </div>
        ${thumbs}
      </div>`
    : "";
  const select =
    p.variations.length > 1
      ? `<label class="block text-sm font-bold text-stone-900">${t("Size", "Tamaño")}
          <select data-product-variation class="mt-1 block w-full rounded-lg border border-stone-300 text-sm p-2 font-normal">${p.variations
            .map((v) => `<option value="${esc(v.id)}">${esc(v.name)} - ${money(v.price_cents)}${v.stock > 0 ? "" : t(" (sold out)", " (agotado)")}</option>`)
            .join("")}</select>
        </label>`
      : "";
  const paragraphs = (p.description || "")
    .split(/\n\s*\n/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => `<p>${esc(t).replace(/\n/g, "<br>")}</p>`)
    .join("\n          ");
  const badges = [
    `<span data-stock-badge class="text-xs uppercase font-extrabold text-[#8C271E] bg-[#FBF6F5] border border-[#F0D5D2] px-2.5 py-0.5 rounded-full">${
      inStock
        ? p.fulfillment === "ship"
          ? t("In Stock &bull; Ready to Ship", "Disponible &bull; Listo para Enviar")
          : t("In Stock &bull; Store Pickup", "Disponible &bull; Recoger en la Tienda")
        : t("Sold Out", "Agotado")
    }</span>`,
    p.heat ? `<span class="text-xs font-bold text-[#8C271E] bg-[#FBF6F5] border border-[#F0D5D2] px-2.5 py-0.5 rounded-full">${es ? `picor ${esc(HEAT_ES[p.heat] || p.heat)}` : `${esc(p.heat)} heat`}</span>` : "",
    p.fulfillment === "pickup"
      ? `<span class="text-xs font-bold text-[#2D5A34] bg-[#EBF2EB] border border-[#D0E2D2] px-2.5 py-0.5 rounded-full">${t("Store pickup only", "Solo para recoger en la tienda")}</span>`
      : "",
  ].filter(Boolean);
  const delivery = es
    ? p.fulfillment === "ship"
      ? `<p>&bull; <strong>Envío por USPS:</strong> un solo precio por pedido<span data-ship-price></span>, empacado a mano y enviado desde Bernalillo.</p>
            <p>&bull; <strong>Recogida gratis en la tienda:</strong> elija recoger en la tienda al pagar y recójalo en 102-B Sheriff's Posse Rd en Bernalillo.</p>`
      : `<p>&bull; <strong>Solo para recoger en la tienda:</strong> pague en línea y recójalo en 102-B Sheriff's Posse Rd en Bernalillo.</p>`
    : p.fulfillment === "ship"
      ? `<p>&bull; <strong>USPS Shipping:</strong> one flat price per order<span data-ship-price></span>, packed by hand and shipped from Bernalillo.</p>
            <p>&bull; <strong>Free Local Store Pickup:</strong> Choose store pickup at checkout and pick it up at 102-B Sheriff's Posse Rd in Bernalillo.</p>`
      : `<p>&bull; <strong>Store pickup only:</strong> pay online, then pick it up at 102-B Sheriff's Posse Rd in Bernalillo.</p>`;

  return `<main class="max-w-6xl mx-auto px-4 py-8 flex-1 w-full space-y-8">

  <div class="max-w-5xl mx-auto space-y-6">
    <nav aria-label="${t("Breadcrumb", "Ruta de navegación")}" class="text-sm text-stone-500">
      <a href="${shop}" class="font-semibold text-[#2D5A34] hover:underline">${t("Shop", "Tienda")}</a> <span aria-hidden="true">/</span> <span aria-current="page">${esc(p.name)}</span>
    </nav>

    <div data-product-slug="${esc(p.slug)}" class="bg-white border-2 border-[#2D5A34]/20 rounded-3xl overflow-hidden shadow-sm grid grid-cols-1 md:grid-cols-2 gap-8 md:items-start p-6 sm:p-8">
      ${gallery}
      <div class="space-y-6">
        <div class="space-y-2">
          <div class="flex flex-wrap items-center gap-2">
            ${badges.join("\n            ")}
          </div>
          <h1 class="text-3xl sm:text-4xl font-extrabold text-stone-900 leading-tight">${esc(p.name)}</h1>
          <div class="flex items-baseline gap-3 pt-1">
            <span data-price class="text-3xl font-black text-stone-900">${money(v0.price_cents)}</span>
            ${p.variations.length === 1 && v0.name ? `<span class="text-xs text-stone-500 font-medium">${esc(v0.name)}</span>` : ""}
          </div>
        </div>
        ${select}
        <div class="text-sm sm:text-base text-stone-700 leading-relaxed space-y-3">
          ${paragraphs}
        </div>
        <div class="space-y-3 pt-2">
          <a data-buy href="${shop}" class="w-full bg-[#8C271E] hover:bg-[#721F18] text-white py-3.5 px-6 rounded-xl font-bold text-sm text-center flex items-center justify-center gap-2 shadow-xs transition">
            <svg class="lucide lucide-shopping-bag w-4 h-4" xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 10a4 4 0 0 1-8 0" /> <path d="M3.103 6.034h17.794" /> <path d="M3.4 5.467a2 2 0 0 0-.4 1.2V20a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6.667a2 2 0 0 0-.4-1.2l-2-2.667A2 2 0 0 0 17 2H7a2 2 0 0 0-1.6.8z" /></svg> ${t("Shop Online", "Comprar en Línea")}
          </a>
          <div class="bg-[#F6F8F5] border border-[#E0E8E1] rounded-xl p-3 text-xs text-stone-600 space-y-1">
            ${delivery}
          </div>
        </div>
      </div>
    </div>

    <p><a href="${shop}" class="text-sm font-bold text-[#2D5A34] hover:underline">&larr; ${t("Back to the Shop", "Regresar a la Tienda")}</a></p>
  </div>

</main>`;
}

// What /shipping/ promises, in Google's terms: no change-of-mind returns on food (damaged or wrong
// items are replaced or refunded, which isn't a return), US addresses, ships in 1-2 business days.
function returnPolicy(origin) {
  return {
    "@type": "MerchantReturnPolicy",
    applicableCountry: "US",
    returnPolicyCategory: "https://schema.org/MerchantReturnNotPermitted",
    merchantReturnLink: `${origin}/shipping/`,
  };
}

function shippingDetails(shipping, priceCents) {
  const free = shipping.free_over_cents && priceCents >= shipping.free_over_cents;
  return {
    "@type": "OfferShippingDetails",
    shippingRate: { "@type": "MonetaryAmount", value: free ? "0.00" : (shipping.fee_cents / 100).toFixed(2), currency: "USD" },
    shippingDestination: { "@type": "DefinedRegion", addressCountry: "US" },
    deliveryTime: {
      "@type": "ShippingDeliveryTime",
      handlingTime: { "@type": "QuantitativeValue", minValue: 1, maxValue: 2, unitCode: "DAY" },
      transitTime: { "@type": "QuantitativeValue", minValue: 2, maxValue: 5, unitCode: "DAY" },
    },
  };
}

// The live store's pages and sitemap always name https://freshforlessnm.com, even when visited on www.
function siteOrigin(store, url) {
  return store.mode === "production" ? "https://freshforlessnm.com" : url.origin;
}

function money(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

function oneLine(s) {
  return (s || "").replace(/\s+/g, " ").trim();
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
