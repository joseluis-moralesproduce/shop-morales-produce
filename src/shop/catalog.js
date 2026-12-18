// Reads the Website Shop from Square: live products, prices, photos and stock at the online location.
// Results are cached for a minute so a busy page doesn't call Square on every visit.

import { square } from "./square.js";

const CACHE_SECONDS = 60;
const CACHE_VERSION = "v1";

export async function loadCatalog(store, ctx, { fresh = false } = {}) {
  const cache = caches.default;
  const cacheKey = new Request(`https://shop-cache.freshforlessnm.invalid/${CACHE_VERSION}/${store.mode}/catalog`);
  if (!fresh) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit.json();
  }
  const catalog = await fetchCatalog(store);
  const res = new Response(JSON.stringify(catalog), {
    headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CACHE_SECONDS}` },
  });
  const put = cache.put(cacheKey, res);
  if (ctx && ctx.waitUntil) ctx.waitUntil(put);
  else await put;
  return catalog;
}

async function fetchCatalog(store) {
  const { ids } = store;
  const items = [];
  let cursor;
  do {
    const body = { category_ids: [ids.category_id], limit: 100 };
    if (cursor) body.cursor = cursor;
    const d = await square(store, "POST", "/v2/catalog/search-catalog-items", body);
    items.push(...(d.items || []));
    cursor = d.cursor;
  } while (cursor);

  const live = items.filter((it) => !it.is_deleted && attr(ids, it, "shop_live") !== false && sellsAt(it, ids.location_id));

  const imageIds = [...new Set(live.flatMap((it) => it.item_data.image_ids || []))];
  const images = {};
  for (let i = 0; i < imageIds.length; i += 1000) {
    const d = await square(store, "POST", "/v2/catalog/batch-retrieve", { object_ids: imageIds.slice(i, i + 1000) });
    for (const o of d.objects || []) if (o.image_data && o.image_data.url) images[o.id] = o.image_data;
  }

  const variationIds = live.flatMap((it) => (it.item_data.variations || []).map((v) => v.id));
  const stock = {};
  for (let i = 0; i < variationIds.length; i += 500) {
    let cur;
    do {
      const body = { catalog_object_ids: variationIds.slice(i, i + 500), location_ids: [ids.location_id], states: ["IN_STOCK"], limit: 1000 };
      if (cur) body.cursor = cur;
      const d = await square(store, "POST", "/v2/inventory/counts/batch-retrieve", body);
      for (const c of d.counts || []) stock[c.catalog_object_id] = Math.max(0, Math.floor(Number(c.quantity) || 0));
      cur = d.cursor;
    } while (cur);
  }

  const products = [];
  for (const it of live) {
    const d = it.item_data;
    const variations = (d.variations || [])
      .filter((v) => !v.is_deleted && sellsAt(v, ids.location_id))
      .map((v) => {
        const vd = v.item_variation_data || {};
        const price = vd.pricing_type === "FIXED_PRICING" && vd.price_money ? vd.price_money.amount : null;
        return { id: v.id, name: vd.name || "", sku: vd.sku || "", price_cents: price, stock: stock[v.id] ?? 0 };
      })
      .filter((v) => Number.isInteger(v.price_cents) && v.price_cents > 0);
    if (!variations.length) continue;
    products.push({
      id: it.id,
      slug: attr(ids, it, "shop_slug") || it.id.toLowerCase(),
      name: d.name,
      description: d.description_plaintext || "",
      fulfillment: attr(ids, it, "shop_fulfillment") === "Pickup only" ? "pickup" : "ship",
      heat: attr(ids, it, "shop_heat") || null,
      featured: attr(ids, it, "shop_featured") === true,
      sort: Number(attr(ids, it, "shop_sort") ?? 1000),
      images: (d.image_ids || []).filter((id) => images[id]).map((id) => ({ id, alt: images[id].caption || d.name })),
      variations,
    });
  }
  products.sort((a, b) => Number(b.featured) - Number(a.featured) || a.sort - b.sort || a.name.localeCompare(b.name));

  // Photo URLs stay on the server: the page asks /api/shop/photo/<id>, which only serves these.
  const photos = {};
  for (const p of products) for (const im of p.images) photos[im.id] = images[im.id].url;

  return { mode: store.mode, loaded_at: new Date().toISOString(), products, photos };
}

function sellsAt(obj, locationId) {
  if ((obj.absent_at_location_ids || []).includes(locationId)) return false;
  return obj.present_at_all_locations === true || (obj.present_at_location_ids || []).includes(locationId);
}

export function attr(ids, obj, key) {
  const field = (ids.fields || {})[key] || {};
  for (const v of Object.values(obj.custom_attribute_values || {})) {
    if (v.custom_attribute_definition_id !== field.id && v.key !== key) continue;
    if (Array.isArray(v.selection_uid_values)) {
      const names = Object.fromEntries(Object.entries(field.options || {}).map(([name, uid]) => [uid, name]));
      return v.selection_uid_values.map((u) => names[u] || u).join(", ");
    }
    if (v.number_value !== undefined) return Number(v.number_value);
    if (v.boolean_value !== undefined) return v.boolean_value;
    if (v.string_value !== undefined) return v.string_value;
  }
  return undefined;
}

// What the page needs, without Square's photo URLs or anything internal.
export function publicCatalog(catalog) {
  return catalog.products.map((p) => ({
    ...p,
    images: p.images.map((im) => ({ url: `/api/shop/photo/${im.id}`, alt: im.alt })),
  }));
}
