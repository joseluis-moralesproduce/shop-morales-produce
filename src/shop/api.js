// Online store API (Fresh For Less website shop).
//   GET  /api/shop/products      products, prices, stock and shipping for the Shop page
//   GET  /api/shop/photo/<id>    a product photo (only photos of live Website Shop products)
//   POST /api/shop/checkout      { items: [{ variation_id, quantity }], delivery: "pickup" | "ship" }
//                                -> { url } of a Square checkout page for exactly those items
//   POST /api/shop/square-webhook  Square's payment notifications -> order alert email (alerts.js)
//   GET  /api/shop/google-feed.xml  product feed for Google Merchant Center (feed.js)
//   POST /api/shop/mcp           the store's voice tools for Claude (mcp.js, tools.js)
//   /api/shop/oauth/*            sign-in for those tools (oauth.js)
// Prices always come from Square: the page only sends which products and how many.

import { storeFor, square, SquareError } from "./square.js";
import { loadCatalog, publicCatalog } from "./catalog.js";
import { handleSquareWebhook } from "./alerts.js";
import { googleFeedXml } from "./feed.js";
import { handleMcp } from "./mcp.js";
import { handleOAuth } from "./oauth.js";

const MAX_LINES = 20;
const MAX_QTY = 50;
const PICKUP_NOTE = "Free pickup at Fresh For Less, 102-B Sheriff's Posse Rd, Bernalillo, NM";

export async function handleShop(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const store = storeFor(request, env);

  if (path === "/api/shop/products") {
    if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET");
    return products(store, ctx);
  }
  if (path.startsWith("/api/shop/photo/")) {
    if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET");
    return photo(store, ctx, path.slice("/api/shop/photo/".length));
  }
  if (path === "/api/shop/mcp") return handleMcp(request, env, ctx);
  if (path.startsWith("/api/shop/oauth/")) return handleOAuth(request, env, ctx, path);
  if (path === "/api/shop/google-feed.xml") {
    if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET");
    return googleFeed(store, ctx, url);
  }
  if (path === "/api/shop/square-webhook") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    try {
      return await handleSquareWebhook(request, env, ctx);
    } catch (err) {
      console.error("square webhook failed", err && err.message);
      return new Response("Error; Square will retry.", { status: 500 });
    }
  }
  if (path === "/api/shop/checkout") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return checkout(request, env, ctx, store, url);
  }
  return json(404, { error: "Not found" });
}

export function shopReady(store) {
  return Boolean(store.token && store.ids.location_id && store.ids.category_id && store.shipping.available);
}

async function products(store, ctx) {
  const base = { mode: store.mode, shipping: store.shipping, pickup: { note: PICKUP_NOTE } };
  if (!shopReady(store)) return json(200, { ...base, ready: false, products: [] }, "no-store");
  try {
    const catalog = await loadCatalog(store, ctx);
    return json(200, { ...base, ready: true, products: publicCatalog(catalog) }, "no-store");
  } catch (err) {
    console.error("shop catalog failed", err && err.message);
    return json(200, { ...base, ready: false, products: [] }, "no-store");
  }
}

// With the shop off the feed is empty, so Google drops the listings. If Square can't be read it
// answers 503 instead, and Merchant Center keeps the last good copy.
async function googleFeed(store, ctx, url) {
  const origin = store.mode === "production" ? "https://freshforlessnm.com" : url.origin;
  let catalog = null;
  if (shopReady(store)) {
    try {
      catalog = await loadCatalog(store, ctx);
    } catch (err) {
      console.error("google feed catalog failed", err && err.message);
      return new Response("Feed not available right now", { status: 503, headers: { "Retry-After": "3600" } });
    }
  }
  return new Response(googleFeedXml(catalog, origin), {
    headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" },
  });
}

async function photo(store, ctx, id) {
  if (!/^[A-Z0-9]{10,40}$/.test(id) || !shopReady(store)) return new Response("Not found", { status: 404 });
  const cache = caches.default;
  const key = new Request(`https://shop-cache.freshforlessnm.invalid/photo/${store.mode}/${id}`);
  const hit = await cache.match(key);
  if (hit) return hit;
  let catalog;
  try {
    catalog = await loadCatalog(store, ctx);
  } catch {
    return new Response("Photo not available", { status: 503 });
  }
  const src = catalog.photos[id];
  if (!src) return new Response("Not found", { status: 404 });
  const upstream = await fetch(src);
  const type = upstream.headers.get("Content-Type") || "";
  if (!upstream.ok || !type.startsWith("image/")) return new Response("Photo not available", { status: 502 });
  const res = new Response(upstream.body, {
    headers: { "Content-Type": type, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

function refererPath(request) {
  try {
    return new URL(request.headers.get("Referer") || "").pathname;
  } catch {
    return "";
  }
}

async function checkout(request, env, ctx, store, url) {
  // Answer in the page's language: the Referer path first, then the cart's own "lang" once it's read.
  let es = /^\/es\//.test(refererPath(request));
  const say = (en, sp) => (es ? sp : en);
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return json(403, { error: say("Please check out from freshforlessnm.com.", "Por favor pague desde freshforlessnm.com.") });
  if (!shopReady(store)) return json(503, { error: say("Online checkout isn't available right now. Please call (505) 717-5380.", "El pago en línea no está disponible ahorita. Llame al (505) 717-5380.") });

  if (env.CHECKOUT_LIMIT) {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const { success } = await env.CHECKOUT_LIMIT.limit({ key: ip });
    if (!success) return json(429, { error: say("Too many tries. Please wait a minute and try again.", "Demasiados intentos. Espere un minuto e intente de nuevo.") });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: say("Your cart couldn't be read. Please try again.", "No pudimos leer su carrito. Intente de nuevo.") });
  }
  if (body && (body.lang === "es" || body.lang === "en")) es = body.lang === "es";
  const delivery = body && body.delivery === "ship" ? "ship" : body && body.delivery === "pickup" ? "pickup" : null;
  const items = Array.isArray(body && body.items) ? body.items : [];
  if (!delivery) return json(400, { error: say("Please choose shipping or store pickup.", "Por favor elija envío o recoger en la tienda.") });
  if (!items.length) return json(400, { error: say("Your cart is empty.", "Su carrito está vacío.") });
  if (items.length > MAX_LINES) return json(400, { error: say("That's a lot of different items. Please call us for big orders: (505) 717-5380.", "Son muchos productos distintos. Para pedidos grandes llámenos: (505) 717-5380.") });

  let catalog;
  try {
    catalog = await loadCatalog(store, ctx, { fresh: true });
  } catch (err) {
    console.error("shop catalog failed", err && err.message);
    return json(502, { error: say("We couldn't reach our checkout. Please try again in a minute.", "No pudimos conectar con el pago. Intente de nuevo en un minuto.") });
  }
  const byVariation = {};
  for (const p of catalog.products) for (const v of p.variations) byVariation[v.id] = { product: p, variation: v };

  const merged = {};
  for (const line of items) {
    const id = line && typeof line.variation_id === "string" ? line.variation_id : "";
    const qty = Number(line && line.quantity);
    if (!byVariation[id]) return json(409, { error: say("Something in your cart isn't sold online anymore. Please refresh the page.", "Algo en su carrito ya no se vende en línea. Por favor recargue la página.") });
    if (!Number.isInteger(qty) || qty < 1) return json(400, { error: say("Please check the quantities in your cart.", "Por favor revise las cantidades en su carrito.") });
    merged[id] = (merged[id] || 0) + qty;
  }

  let subtotal = 0;
  const lineItems = [];
  for (const [id, qty] of Object.entries(merged)) {
    const { product, variation } = byVariation[id];
    const label = variation.name ? `${product.name} (${variation.name})` : product.name;
    if (qty > MAX_QTY) return json(400, { error: say(`For more than ${MAX_QTY} of ${label}, please call us: (505) 717-5380.`, `Para más de ${MAX_QTY} de ${label}, llámenos: (505) 717-5380.`) });
    if (qty > variation.stock) {
      return json(409, {
        error: variation.stock > 0 ? say(`We only have ${variation.stock} of ${label} left.`, `Solo nos quedan ${variation.stock} de ${label}.`) : say(`${label} just sold out.`, `${label} se acaba de agotar.`),
        variation_id: id,
        stock: variation.stock,
      });
    }
    if (delivery === "ship" && product.fulfillment !== "ship") {
      return json(400, { error: say(`${label} is store pickup only. Choose store pickup, or remove it to ship the rest.`, `${label} es solo para recoger en la tienda. Elija recoger en la tienda, o quítelo para enviar lo demás.`) });
    }
    subtotal += variation.price_cents * qty;
    lineItems.push({ catalog_object_id: id, quantity: String(qty) });
  }

  const order = {
    location_id: store.ids.location_id,
    reference_id: referenceId(),
    source: { name: "Fresh For Less website" },
    line_items: lineItems,
  };
  // Orders from the Spanish pages are tagged so the order alert and the shipped email know (alerts.js).
  if (es) order.metadata = { lang: "es" };
  const options = { redirect_url: `${url.origin}${es ? "/es" : ""}/shop/thanks/`, allow_tipping: false };
  let shippingCents = 0;
  if (delivery === "pickup") {
    order.fulfillments = [{ type: "PICKUP", state: "PROPOSED", pickup_details: { schedule_type: "ASAP", note: PICKUP_NOTE } }];
  } else {
    const s = store.shipping;
    shippingCents = s.free_over_cents && subtotal >= s.free_over_cents ? 0 : s.fee_cents;
    options.ask_for_shipping_address = true;
    options.shipping_fee = { name: shippingCents === 0 ? `Free ${s.name}` : s.name, charge: { amount: shippingCents, currency: "USD" } };
  }

  try {
    const d = await square(store, "POST", "/v2/online-checkout/payment-links", {
      idempotency_key: crypto.randomUUID(),
      order,
      checkout_options: options,
    });
    const link = d.payment_link || {};
    if (!link.url) throw new SquareError("no payment link url");
    console.log("shop checkout", store.mode, order.reference_id, link.order_id, delivery, subtotal, shippingCents);
    return json(200, { url: link.url, reference: order.reference_id, subtotal_cents: subtotal, shipping_cents: shippingCents });
  } catch (err) {
    console.error("shop checkout failed", err && err.message);
    return json(502, { error: say("We couldn't start checkout. Please try again, or call (505) 717-5380.", "No pudimos iniciar el pago. Intente de nuevo o llame al (505) 717-5380.") });
  }
}

function referenceId() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return "WEB-" + Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

function json(status, body, cache = "no-store") {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": cache },
  });
}

function methodNotAllowed(allow) {
  return new Response("Method Not Allowed", { status: 405, headers: { Allow: allow } });
}
