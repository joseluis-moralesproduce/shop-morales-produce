// Product feed for Google Merchant Center (free listings in Google Shopping and Search).
//   GET /api/shop/google-feed.xml
// Merchant Center fetches this URL on a schedule (Products -> Add products -> "Scheduled fetch").
// One <item> per size (Square variation) of every live Website Shop product that can ship;
// pickup-only products are left out, because a Google listing must be deliverable.
// Shipping prices and the return policy are set once in Merchant Center itself (same numbers as
// scripts/shop/shipping.json and /shipping/), not per item here.

const BRAND = "Fresh For Less";

export function googleFeedXml(catalog, origin) {
  const items = [];
  for (const p of catalog ? catalog.products : []) {
    if (p.fulfillment !== "ship" || !p.images.length) continue;
    const grouped = p.variations.length > 1;
    const description = oneLine(p.description) || `${p.name} from Fresh For Less, a family produce market in Bernalillo, New Mexico.`;
    const photos = p.images.map((im) => `${origin}/api/shop/photo/${im.id}`);
    for (const v of p.variations) {
      const size = v.name && v.name !== "Regular" ? v.name : "";
      const title = size && !p.name.toLowerCase().includes(size.toLowerCase()) ? `${p.name}, ${size}` : p.name;
      const fields = [
        ["g:id", v.id],
        ["g:title", title.slice(0, 150)],
        ["g:description", description.slice(0, 5000)],
        ["g:link", `${origin}/shop/${p.slug}/`],
        ["g:image_link", photos[0]],
        ...photos.slice(1, 11).map((u) => ["g:additional_image_link", u]),
        ["g:availability", v.stock > 0 ? "in_stock" : "out_of_stock"],
        ["g:price", `${(v.price_cents / 100).toFixed(2)} USD`],
        ["g:condition", "new"],
        ["g:brand", BRAND],
        ["g:identifier_exists", "no"],
      ];
      if (grouped) fields.push(["g:item_group_id", p.id]);
      if (grouped && size) fields.push(["g:size", size.slice(0, 100)]);
      items.push(`    <item>\n${fields.map(([k, val]) => `      <${k}>${esc(val)}</${k}>`).join("\n")}\n    </item>\n`);
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>Fresh For Less Shop</title>
    <link>${esc(`${origin}/shop/`)}</link>
    <description>New Mexico chile and pantry goods from Fresh For Less, a family produce market in Bernalillo, NM.</description>
${items.join("")}  </channel>
</rss>
`;
}

function oneLine(s) {
  return (s || "").replace(/\s+/g, " ").trim();
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
}
