// The store's voice tools (names start with shop_), served to Claude by src/shop/mcp.js.
// They do what scripts/shop/shop.py does, from the phone: only Website Shop items, stock at the
// online location, and website orders (online location + source "Fresh For Less website").
// They never touch the ERP's payment links or orders, never delete anything, never refund, and
// can't change shipping prices (that's scripts/shop/shipping.json, changed through a pull request).
//
// Every change works in two steps: called without confirm it only answers with a one-line preview
// (nothing saved); called again with confirm: true it saves, and the change is written to D1's
// tool_log with who made it.

import { square, SquareError } from "./square.js";
import { attr, loadCatalog } from "./catalog.js";
import { UserError } from "./errors.js";
import { TASK_TOOLS, taskSummary, closeTasks, safely, nameForEmail, LOW_STOCK } from "./tasks.js";

const ORDER_SOURCE = "Fresh For Less website";
const LOCATION_NAME = "Fresh For Less Online";
const HEAT = ["Mild", "Medium", "Hot", "Extra hot"];

const productArg = { type: "string", description: "The product: its name (or part of it), website link name, or SKU." };
const sizeArg = { type: "string", description: "Which size, when the product comes in more than one (e.g. \"8 oz\")." };
const confirmArg = {
  type: "boolean",
  description: "Leave out (or false) to get a preview without saving. Set true to save, after reading the preview to the person.",
};

export const TOOLS = [
  {
    name: "shop_status",
    title: "Shop status",
    description: "How the Fresh For Less online shop is doing right now: live or test, whether checkout is turned on, the shipping price, how many products are on the website, and how many paid orders are waiting to ship or be picked up.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: status,
  },
  {
    name: "shop_list_products",
    title: "List shop products",
    description: "List every product in the Fresh For Less website shop with its sizes, prices, stock at the online location, and whether it shows on the website.",
    inputSchema: {
      type: "object",
      properties: { search: { type: "string", description: "Only products whose name contains these words." } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: listProducts,
  },
  {
    name: "shop_product_details",
    title: "Product details",
    description: "Everything about one website shop product: sizes, prices, SKUs, stock, description, web address, heat level, pickup-only, photos.",
    inputSchema: { type: "object", properties: { product: productArg }, required: ["product"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: productDetails,
  },
  {
    name: "shop_add_product",
    title: "Add a product",
    description:
      "Add a new product to the Fresh For Less website shop (e.g. \"red chile powder, 8 oz, 9 dollars, 20 in stock\"). " +
      "A product without a photo stays hidden from the website until a photo is added (in the Square app or Dashboard: Items > the product > photo) and it's shown with shop_show_product. " +
      "Call without confirm first and read the preview back.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Product name as customers should see it, e.g. \"Ground Red Chile Powder (Medium)\"." },
        price: { type: "string", description: "Price in dollars, e.g. \"9\" or \"9.50\"." },
        size: { type: "string", description: "Size or package, e.g. \"8 oz bag\". Leave out for one size." },
        stock: { type: "integer", minimum: 0, maximum: 100000, description: "How many are on hand for the website." },
        description: { type: "string", description: "A few plain sentences for the product page." },
        sku: { type: "string", description: "SKU, if it has one." },
        pickup_only: { type: "boolean", description: "True for heavy or fragile things that can't ship (store pickup only)." },
        heat: { type: "string", enum: HEAT, description: "Chile heat level, for chile products." },
        confirm: confirmArg,
      },
      required: ["name", "price"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: addProduct,
  },
  {
    name: "shop_set_price",
    title: "Change a price",
    description: "Change a website shop product's price. A price going down must be confirmed with the person first. Call without confirm first and read the preview back.",
    inputSchema: {
      type: "object",
      properties: { product: productArg, price: { type: "string", description: "New price in dollars, e.g. \"10\" or \"9.50\"." }, size: sizeArg, confirm: confirmArg },
      required: ["product", "price"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: setPrice,
  },
  {
    name: "shop_set_stock",
    title: "Update stock",
    description:
      "Set or adjust how many of a product are in stock for the website (the Fresh For Less Online location). " +
      "mode \"set\" (default) sets the count (\"we have 20\"); mode \"add\" adds to it (\"add 12\", or a negative number to take some off). Call without confirm first.",
    inputSchema: {
      type: "object",
      properties: {
        product: productArg,
        quantity: { type: "integer", minimum: -100000, maximum: 100000 },
        mode: { type: "string", enum: ["set", "add"] },
        size: sizeArg,
        confirm: confirmArg,
      },
      required: ["product", "quantity"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: setStock,
  },
  {
    name: "shop_update_product",
    title: "Change product details",
    description:
      "Change a product's name, description, heat level, pickup-only setting, featured flag or order on the shop page. Its web address stays the same. Call without confirm first.",
    inputSchema: {
      type: "object",
      properties: {
        product: productArg,
        name: { type: "string" },
        description: { type: "string" },
        heat: { type: "string", enum: HEAT },
        pickup_only: { type: "boolean" },
        featured: { type: "boolean", description: "Featured products show first on the shop page." },
        sort: { type: "integer", minimum: 0, maximum: 100000, description: "Lower numbers show earlier on the shop page." },
        confirm: confirmArg,
      },
      required: ["product"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: updateProduct,
  },
  {
    name: "shop_hide_product",
    title: "Hide a product",
    description: "Take a product off the website (it stays in Square and can be shown again). Always ask the person before hiding. Call without confirm first.",
    inputSchema: { type: "object", properties: { product: productArg, confirm: confirmArg }, required: ["product"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: (ctx, a) => visibility(ctx, a, false),
  },
  {
    name: "shop_show_product",
    title: "Show a product",
    description: "Put a hidden product back on the website. Call without confirm first.",
    inputSchema: { type: "object", properties: { product: productArg, confirm: confirmArg }, required: ["product"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (ctx, a) => visibility(ctx, a, true),
  },
  {
    name: "shop_orders",
    title: "Website orders",
    description: "Paid website orders still to ship or hand over at the store, with what to pack and who it's for. include_done adds finished ones.",
    inputSchema: {
      type: "object",
      properties: {
        include_done: { type: "boolean" },
        days: { type: "integer", minimum: 1, maximum: 365, description: "How far back to look (default 30 days)." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: orders,
  },
  {
    name: "shop_mark_order_done",
    title: "Mark an order shipped or picked up",
    description:
      "Mark a website order (WEB-XXXXXXXX) shipped, with its tracking number, or picked up at the store (no tracking). Call without confirm first.",
    inputSchema: {
      type: "object",
      properties: {
        order: { type: "string", description: "The order reference, e.g. WEB-1A2B3C4D." },
        tracking: { type: "string", description: "Tracking number, for orders that ship." },
        carrier: { type: "string", description: "Carrier (default USPS)." },
        confirm: confirmArg,
      },
      required: ["order"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: markOrderDone,
  },
  // The store's to-do list (src/shop/tasks.js): shop_tasks, shop_add_task, shop_update_task.
  ...TASK_TOOLS,
];

export async function runTool(name, args, ctx) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { text: `There's no tool named ${name}.`, isError: true };
  if (!tool.noSquare && !ctx.store.token || !ctx.store.ids.location_id || !ctx.store.ids.category_id) {
    return {
      text: `The store isn't connected to Square ${ctx.store.mode === "production" ? "(live)" : "(Sandbox)"} yet: the Worker secret ${ctx.store.mode === "production" ? "SQUARE_TOKEN_LIVE" : "SQUARE_TOKEN_SANDBOX"} is missing.`,
      isError: true,
    };
  }
  try {
    const text = await tool.run(ctx, args || {});
    return { text, isError: false };
  } catch (err) {
    if (err instanceof UserError) return { text: err.message, isError: true };
    if (err instanceof SquareError) {
      console.error("shop tool square error", name, err.message);
      return { text: `Square refused that: ${err.message}`, isError: true };
    }
    console.error("shop tool failed", name, err && err.stack);
    return { text: "Something went wrong on the store's side; nothing more was changed. Try again, or ask JL.", isError: true };
  }
}

// ---------- reads ----------

async function status(ctx) {
  const { store } = ctx;
  const items = await shopItems(store);
  const live = items.filter((it) => attr(store.ids, it, "shop_live") !== false);
  const open = (await websiteOrders(store, ["OPEN"], 30)).filter((o) => paid(o) && (fulfillment(o) || {}).state !== "COMPLETED");
  const toShip = open.filter((o) => (fulfillment(o) || {}).type === "SHIPMENT").length;
  const s = store.shipping;
  const ship = s.available
    ? `shipping ${dollars(s.fee_cents)} per order${s.free_over_cents ? `, free over ${dollars(s.free_over_cents)}` : ""}`
    : "no shipping price set yet, so the cart is off";
  const setup = items.map((it) => ({ it, why: locationProblem(store, it) })).filter((x) => x.why);
  return [
    `${store.mode === "production" ? "Live store (freshforlessnm.com)" : "TEST store (Square Sandbox)"}: ${ship}.`,
    `${live.length} product(s) on the website, ${items.length - live.length} hidden.`,
    `${open.length} paid order(s) waiting: ${toShip} to ship, ${open.length - toShip} for pickup.`,
    ...setup.map((x) => `Needs setup: ${x.it.item_data.name} ${x.why}. JL can fix it with "shop.py online-only".`),
    ...missingSecrets(ctx.env, store.mode).map((x) => `Not set up yet: ${x}.`),
    (await safely("summary", () => taskSummary(ctx.env, store.mode))) || "",
  ].filter(Boolean).join("\n");
}

async function listProducts(ctx, a) {
  const { store } = ctx;
  let items = await shopItems(store);
  const q = clean(a.search, 100).toLowerCase();
  if (q) items = items.filter((it) => it.item_data.name.toLowerCase().includes(q));
  if (!items.length) return q ? `No website shop product matches "${a.search}".` : "The website shop has no products yet.";
  const stock = await counts(store, items.flatMap((it) => (it.item_data.variations || []).map((v) => v.id)));
  items.sort((x, y) => (sortOf(store, x) - sortOf(store, y)) || x.item_data.name.localeCompare(y.item_data.name));
  return `${items.length} product(s)${store.mode === "production" ? "" : " (TEST store)"}:\n\n` + items.map((it) => describe(store, it, stock)).join("\n\n");
}

async function productDetails(ctx, a) {
  const { store } = ctx;
  const it = findItem(store, await shopItems(store), a.product);
  const stock = await counts(store, (it.item_data.variations || []).map((v) => v.id));
  const lines = [describe(store, it, stock)];
  const slug = attr(store.ids, it, "shop_slug");
  if (slug) lines.push(`   web address: ${siteHost(store)}/shop/${slug}/`);
  const desc = it.item_data.description_plaintext;
  if (desc) lines.push(`   description: ${desc}`);
  return lines.join("\n");
}

async function orders(ctx, a) {
  const { store } = ctx;
  const days = Number.isInteger(a.days) ? a.days : 30;
  let list = (await websiteOrders(store, a.include_done ? ["OPEN", "COMPLETED"] : ["OPEN"], days)).filter(paid);
  if (!a.include_done) list = list.filter((o) => (fulfillment(o) || {}).state !== "COMPLETED");
  if (!list.length) return `No ${a.include_done ? "" : "open "}website orders in the last ${days} days${store.mode === "production" ? "" : " (TEST store)"}.`;
  const nShip = list.filter((o) => (fulfillment(o) || {}).type === "SHIPMENT").length;
  return (
    `${list.length} ${a.include_done ? "" : "open "}website order(s): ${nShip} to ship, ${list.length - nShip} pickup.\n\n` +
    list.map(describeOrder).join("\n\n")
  );
}

// ---------- changes ----------

async function addProduct(ctx, a) {
  const { store } = ctx;
  const name = clean(a.name, 255);
  if (!name) throw new UserError("Say the product's name.");
  const price = money(a.price);
  const size = clean(a.size, 255);
  const sku = clean(a.sku, 40);
  const description = clean(a.description, 4000, true);
  const slug = slugify(`${name} ${size}`);
  if (!slug) throw new UserError("That name doesn't make a usable web address; use letters or numbers.");
  if (a.stock !== undefined && (!Number.isInteger(a.stock) || a.stock < 0)) throw new UserError("Stock must be a whole number, 0 or more.");
  const items = await shopItems(store);
  const dupe = items.find((it) => it.item_data.name.toLowerCase() === name.toLowerCase() || attr(store.ids, it, "shop_slug") === slug);
  if (dupe) throw new UserError(`"${dupe.item_data.name}" is already in the shop. Change its price or stock instead.`);

  const summary =
    `${name} (${size || "one size"}) at ${dollars(price)}${sku ? `, SKU ${sku}` : ""}, ` +
    `${a.stock !== undefined ? `${a.stock} in stock` : "stock not counted"}, ${a.pickup_only ? "store pickup only" : "ships or pickup"}` +
    `${a.heat ? `, heat ${a.heat}` : ""}. Web address ${siteHost(store)}/shop/${slug}/. ` +
    "It stays hidden from the website until it has a photo.";
  if (!a.confirm) return preview(`Add ${summary}`);

  const loc = store.ids.location_id;
  const variation = {
    type: "ITEM_VARIATION",
    id: "#var",
    present_at_all_locations: false,
    present_at_location_ids: [loc],
    item_variation_data: {
      item_id: "#item",
      name: size || "Regular",
      pricing_type: "FIXED_PRICING",
      price_money: { amount: price, currency: "USD" },
      track_inventory: true,
      location_overrides: [{ location_id: loc, track_inventory: true }],
      ...(sku ? { sku } : {}),
    },
  };
  const item = {
    type: "ITEM",
    id: "#item",
    present_at_all_locations: false,
    present_at_location_ids: [loc],
    custom_attribute_values: attrValues(store.ids, { slug, live: false, fulfillment: a.pickup_only ? "pickup" : "ship", heat: a.heat }),
    item_data: {
      name,
      product_type: "REGULAR",
      categories: [{ id: store.ids.category_id }],
      reporting_category: { id: store.ids.category_id },
      variations: [variation],
      ...(description ? { description } : {}),
    },
  };
  // Same product within the same 5 minutes = same key, so a "yes, save it" sent twice at once can't add
  // it twice (later repeats are caught by the name check above). Not longer: Square replays its old
  // answer for a reused key, so a product deleted and added again later would silently not be made.
  const key = await hashKey(`add:${store.mode}:${slug}:${Math.floor(Date.now() / 300000)}`);
  const res = await square(store, "POST", "/v2/catalog/object", { idempotency_key: key, object: item });
  const obj = res.catalog_object;
  if (a.stock !== undefined) await putStock(store, obj.item_data.variations[0].id, a.stock);
  await done(ctx, "shop_add_product", a, `added ${obj.id}`);
  return `Saved: added ${name} (${size || "one size"}) at ${dollars(price)}${a.stock !== undefined ? `, ${a.stock} in stock` : ""}. ` +
    "It's hidden until it has a photo: add one in the Square app (Items > the product > photo), then say \"show it on the website\".";
}

async function setPrice(ctx, a) {
  const { store } = ctx;
  const it = findItem(store, await shopItems(store), a.product);
  const v = pickVariation(it, a.size);
  const vd = v.item_variation_data;
  const old = vd.price_money ? vd.price_money.amount : null;
  const next = money(a.price);
  const label = `${it.item_data.name}${vd.name && vd.name !== "Regular" ? ` (${vd.name})` : ""}`;
  if (old === next) return `${label} is already ${dollars(next)}. Nothing to change.`;
  if (otherLocations(store, it)) {
    throw new UserError(`${it.item_data.name} is also set up at the store's Square location, so a price change here would change it there too. ` +
      `Website prices are kept separate from the store's: JL moves it to the online store only ("shop.py online-only"), then the price can change here.`);
  }
  const down = old !== null && next < old;
  if (!a.confirm) return preview(`${down ? "ASK FIRST, the price goes DOWN: " : ""}${label}: ${dollars(old)} to ${dollars(next)}.`);
  vd.price_money = { amount: next, currency: "USD" };
  vd.pricing_type = "FIXED_PRICING";
  await square(store, "POST", "/v2/catalog/object", { idempotency_key: crypto.randomUUID(), object: v });
  await done(ctx, "shop_set_price", a, `${old} -> ${next}`);
  return `Saved: ${label} is now ${dollars(next)} (was ${dollars(old)}).`;
}

async function setStock(ctx, a) {
  const { store } = ctx;
  if (!Number.isInteger(a.quantity)) throw new UserError("Say how many, as a whole number.");
  const mode = a.mode === "add" ? "add" : "set";
  if (mode === "set" && a.quantity < 0) throw new UserError("Stock can't be set below 0.");
  const it = findItem(store, await shopItems(store), a.product);
  const v = pickVariation(it, a.size);
  const cur = (await counts(store, [v.id]))[v.id];
  const curN = cur === undefined ? 0 : cur;
  const next = mode === "set" ? a.quantity : curN + a.quantity;
  if (next < 0) throw new UserError(`That would leave ${next}; there are only ${curN}.`);
  const vn = v.item_variation_data.name;
  const label = `${it.item_data.name}${vn && vn !== "Regular" ? ` (${vn})` : ""}`;
  if (!a.confirm) return preview(`${label} stock at ${LOCATION_NAME}: ${cur === undefined ? "not counted" : curN} to ${next}.`);
  // "Add" goes in as a change (+N or -N), so a sale at the same moment isn't overwritten; "set" is a count.
  if (mode === "add") await adjustStock(store, v.id, a.quantity);
  else await putStock(store, v.id, next);
  await done(ctx, "shop_set_stock", a, `${cur ?? "none"} -> ${next}`);
  // Back above the low mark: the restock task (src/shop/tasks.js) is done.
  if (next > LOW_STOCK) await safely("restock close", () => closeTasks(ctx.env, store.mode, "restock", v.id, nameForEmail(ctx.env, ctx.email)));
  return `Saved: ${label} now has ${next} in stock (was ${cur === undefined ? "not counted" : curN}).`;
}

async function updateProduct(ctx, a) {
  const { store } = ctx;
  const it = findItem(store, await shopItems(store), a.product);
  const d = it.item_data;
  const changes = [];
  const name = a.name !== undefined ? clean(a.name, 255) : undefined;
  if (name !== undefined) {
    if (!name) throw new UserError("The new name can't be blank.");
    if (name !== d.name) changes.push(`name to "${name}"`);
  }
  const description = a.description !== undefined ? clean(a.description, 4000, true) : undefined;
  if (description !== undefined) changes.push(description ? "new description" : "description removed");
  if (a.heat !== undefined) changes.push(`heat to ${a.heat}`);
  if (a.pickup_only !== undefined) changes.push(a.pickup_only ? "store pickup only" : "ships or pickup");
  if (a.featured !== undefined) changes.push(a.featured ? "featured" : "not featured");
  if (a.sort !== undefined) changes.push(`shop order ${a.sort}`);
  if (!changes.length) throw new UserError("Say what to change: name, description, heat, pickup only, featured or order.");
  if (!a.confirm) return preview(`${d.name}: ${changes.join(", ")}.${description ? ` Description: "${description}"` : ""}`);

  if (name !== undefined) d.name = name;
  if (description !== undefined) {
    if (description) d.description = description;
    else delete d.description;
    delete d.description_html;
    delete d.description_plaintext;
  }
  const vals = attrValues(store.ids, {
    heat: a.heat,
    fulfillment: a.pickup_only === undefined ? undefined : a.pickup_only ? "pickup" : "ship",
    featured: a.featured,
    sort: a.sort,
  });
  it.custom_attribute_values = { ...(it.custom_attribute_values || {}), ...vals };
  await square(store, "POST", "/v2/catalog/object", { idempotency_key: crypto.randomUUID(), object: it });
  await done(ctx, "shop_update_product", a, changes.join(", "));
  return `Saved: ${name || d.name}: ${changes.join(", ")}.`;
}

async function visibility(ctx, a, live) {
  const { store } = ctx;
  const it = findItem(store, await shopItems(store), a.product);
  const name = it.item_data.name;
  const now = attr(store.ids, it, "shop_live") !== false;
  if (now === live) return `${name} is already ${live ? "on" : "off"} the website.`;
  const noPhoto = live && !(it.item_data.image_ids || []).length;
  if (!a.confirm) {
    return preview(
      live
        ? `Show ${name} on the website.${noPhoto ? " It has NO PHOTO yet, so it would show without a picture; add one in the Square app first if you can." : ""}`
        : `ASK FIRST: hide ${name} from the website (it stays in Square and can come back).`,
    );
  }
  it.custom_attribute_values = { ...(it.custom_attribute_values || {}), ...attrValues(store.ids, { live }) };
  await square(store, "POST", "/v2/catalog/object", { idempotency_key: crypto.randomUUID(), object: it });
  await done(ctx, live ? "shop_show_product" : "shop_hide_product", a, live ? "shown" : "hidden");
  return `Saved: ${name} is ${live ? "on" : "off"} the website${live ? " (it can take a minute to appear)" : ""}.`;
}

async function markOrderDone(ctx, a) {
  const { store } = ctx;
  const ref = clean(a.order, 60).toUpperCase();
  if (!ref) throw new UserError("Say the order reference, like WEB-1A2B3C4D.");
  const o = (await websiteOrders(store, ["OPEN", "COMPLETED"], 120)).find((x) => (x.reference_id || "").toUpperCase() === ref || x.id === a.order);
  if (!o) throw new UserError(`No website order ${ref} in the last 120 days.`);
  const f = fulfillment(o);
  if (!paid(o)) throw new UserError(`${ref} isn't paid, so it can't be marked done.`);
  if (!f) throw new UserError(`${ref} has no shipping or pickup details.`);
  if (f.state === "COMPLETED" || o.state === "COMPLETED") return `${ref} is already marked done.`;
  const tracking = clean(a.tracking, 100).replace(/\s+/g, "");
  const carrier = clean(a.carrier, 40) || "USPS";
  if (f.type === "SHIPMENT" && !tracking) throw new UserError(`${ref} ships: say the tracking number.`);
  const what = f.type === "SHIPMENT" ? `SHIPPED by ${carrier}, tracking ${tracking}` : "PICKED UP";
  if (!a.confirm) return preview(`Mark ${ref} ${what}.\n${describeOrder(o)}`);
  const upd = { uid: f.uid, state: "COMPLETED" };
  if (f.type === "SHIPMENT") upd.shipment_details = { carrier, tracking_number: tracking, shipped_at: new Date().toISOString().replace(/\.\d+Z$/, "Z") };
  await square(store, "PUT", `/v2/orders/${encodeURIComponent(o.id)}`, {
    idempotency_key: crypto.randomUUID(),
    order: { location_id: o.location_id, version: o.version, fulfillments: [upd], state: "COMPLETED" },
  });
  await done(ctx, "shop_mark_order_done", a, what);
  await safely("order close", () => closeTasks(ctx.env, store.mode, "order", o.id, nameForEmail(ctx.env, ctx.email)));
  return `Saved: ${ref} is marked ${what}.`;
}

// ---------- Square helpers ----------

// Square's list (not its search, which runs a few seconds behind), filtered to the Website Shop,
// so a product just added is found right away.
async function shopItems(store) {
  const out = [];
  let cursor;
  do {
    const d = await square(store, "GET", `/v2/catalog/list?types=ITEM${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const it of d.objects || []) {
      const data = it.item_data || {};
      const cats = (data.categories || []).map((c) => c.id);
      if (!it.is_deleted && (cats.includes(store.ids.category_id) || data.category_id === store.ids.category_id)) out.push(it);
    }
    cursor = d.cursor;
  } while (cursor);
  return out;
}

async function counts(store, ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 500) {
    let cursor;
    do {
      const body = { catalog_object_ids: ids.slice(i, i + 500), location_ids: [store.ids.location_id], states: ["IN_STOCK"], limit: 1000 };
      if (cursor) body.cursor = cursor;
      const d = await square(store, "POST", "/v2/inventory/counts/batch-retrieve", body);
      for (const c of d.counts || []) out[c.catalog_object_id] = Number(c.quantity) || 0;
      cursor = d.cursor;
    } while (cursor);
  }
  return out;
}

async function adjustStock(store, variationId, delta) {
  if (!delta) return;
  await square(store, "POST", "/v2/inventory/changes/batch-create", {
    idempotency_key: crypto.randomUUID(),
    changes: [
      {
        type: "ADJUSTMENT",
        adjustment: {
          catalog_object_id: variationId,
          location_id: store.ids.location_id,
          // Square moves stock between states: NONE -> IN_STOCK adds; IN_STOCK -> WASTE takes away.
          from_state: delta > 0 ? "NONE" : "IN_STOCK",
          to_state: delta > 0 ? "IN_STOCK" : "WASTE",
          quantity: String(Math.abs(delta)),
          occurred_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
        },
      },
    ],
  });
}

async function putStock(store, variationId, qty) {
  await square(store, "POST", "/v2/inventory/changes/batch-create", {
    idempotency_key: crypto.randomUUID(),
    changes: [
      {
        type: "PHYSICAL_COUNT",
        physical_count: {
          catalog_object_id: variationId,
          state: "IN_STOCK",
          location_id: store.ids.location_id,
          quantity: String(qty),
          occurred_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
        },
      },
    ],
  });
}

// Paid website orders only: the online location and source "Fresh For Less website". The ERP's
// invoice orders (another location, source "Morales Produce") are never read.
async function websiteOrders(store, states, days) {
  const since = new Date(Date.now() - days * 86400000).toISOString().replace(/\.\d+Z$/, "Z");
  const out = [];
  let cursor;
  do {
    const body = {
      location_ids: [store.ids.location_id],
      limit: 100,
      query: {
        filter: { state_filter: { states }, source_filter: { source_names: [ORDER_SOURCE] }, date_time_filter: { created_at: { start_at: since } } },
        sort: { sort_field: "CREATED_AT", sort_order: "DESC" },
      },
    };
    if (cursor) body.cursor = cursor;
    const d = await square(store, "POST", "/v2/orders/search", body);
    out.push(...(d.orders || []).filter((o) => o.location_id === store.ids.location_id && (o.source || {}).name === ORDER_SOURCE));
    cursor = d.cursor;
  } while (cursor);
  return out;
}

function findItem(store, items, ref) {
  const r = clean(ref, 200).toLowerCase();
  if (!r) throw new UserError("Say which product.");
  const exact = items.find(
    (it) =>
      (it.item_data.variations || []).some((v) => (v.item_variation_data.sku || "").toLowerCase() === r) ||
      String(attr(store.ids, it, "shop_slug") || "").toLowerCase() === r ||
      it.item_data.name.toLowerCase() === r,
  );
  if (exact) return exact;
  const words = r.split(/\s+/).filter(Boolean);
  const hits = items.filter((it) => words.every((w) => it.item_data.name.toLowerCase().includes(w)));
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new UserError(`No website shop product matches "${ref}". Use shop_list_products to see them.`);
  throw new UserError(`"${ref}" could be: ${hits.map((h) => h.item_data.name).join("; ")}. Which one?`);
}

function pickVariation(it, size) {
  const vs = (it.item_data.variations || []).filter((v) => !v.is_deleted);
  const s = clean(size, 255).toLowerCase();
  if (vs.length === 1 && !s) return vs[0];
  if (s) {
    const m = vs.find((v) => (v.item_variation_data.name || "").toLowerCase() === s) || vs.find((v) => (v.item_variation_data.name || "").toLowerCase().includes(s));
    if (m) return m;
  }
  throw new UserError(`${it.item_data.name} comes in: ${vs.map((v) => v.item_variation_data.name || "?").join(", ")}. Which size?`);
}

function attrValues(ids, a) {
  const vals = {};
  const put = (key, value) => {
    const f = ids.fields[key];
    if (f.type === "SELECTION") {
      const match = Object.keys(f.options).find((n) => n.toLowerCase() === String(value).toLowerCase());
      if (!match) throw new UserError(`It must be one of: ${Object.keys(f.options).join(", ")}.`);
      vals[key] = { selection_uid_values: [f.options[match]] };
    } else if (f.type === "BOOLEAN") vals[key] = { boolean_value: Boolean(value) };
    else if (f.type === "NUMBER") vals[key] = { number_value: String(Math.trunc(Number(value))) };
    else vals[key] = { string_value: String(value) };
  };
  if (a.slug) put("shop_slug", a.slug);
  if (a.live !== undefined) put("shop_live", a.live);
  if (a.fulfillment) put("shop_fulfillment", a.fulfillment === "pickup" ? "Pickup only" : "Ship or pickup");
  if (a.heat) put("shop_heat", a.heat);
  if (a.featured !== undefined) put("shop_featured", a.featured);
  if (a.sort !== undefined) put("shop_sort", a.sort);
  return vals;
}

function describe(store, it, stock) {
  const d = it.item_data;
  const hidden = attr(store.ids, it, "shop_live") === false;
  const lines = [`${d.name}${hidden ? "  [hidden from website]" : ""}`];
  for (const v of (d.variations || []).filter((x) => !x.is_deleted)) {
    const vd = v.item_variation_data;
    const q = stock[v.id];
    lines.push(`   ${vd.name && vd.name !== "Regular" ? vd.name : "one size"}: ${dollars(vd.price_money ? vd.price_money.amount : null)}, ` +
      `stock ${q === undefined ? "not counted" : q}${vd.sku ? `, SKU ${vd.sku}` : ""}`);
  }
  const extras = [];
  if (attr(store.ids, it, "shop_fulfillment") === "Pickup only") extras.push("store pickup only");
  const heat = attr(store.ids, it, "shop_heat");
  if (heat) extras.push(`heat ${heat}`);
  if (attr(store.ids, it, "shop_featured") === true) extras.push("featured");
  extras.push(`${(d.image_ids || []).length} photo(s)`);
  lines.push(`   ${extras.join(", ")}`);
  const why = locationProblem(store, it);
  if (why) lines.push(`   NEEDS SETUP: ${why}`);
  return lines.join("\n");
}

function paid(o) {
  return Boolean((o.tenders || []).length) && ((o.net_amount_due_money || {}).amount ?? 1) === 0;
}

function fulfillment(o) {
  return (o.fulfillments || []).find((f) => f.type === "SHIPMENT" || f.type === "PICKUP") || null;
}

function describeOrder(o) {
  const f = fulfillment(o);
  const det = f ? (f.type === "SHIPMENT" ? f.shipment_details : f.pickup_details) || {} : {};
  const r = det.recipient || {};
  const ad = r.address || {};
  let how = "no delivery info";
  if (f && f.type === "SHIPMENT") {
    how = `SHIP to ${shopper(r.display_name)}, ${shopper([ad.address_line_1, ad.address_line_2, ad.locality, ad.administrative_district_level_1, ad.postal_code].filter(Boolean).join(", "))}`;
    if (det.tracking_number) how += `; tracking ${shopper(`${det.carrier || ""} ${det.tracking_number}`.trim())}`;
  } else if (f) {
    how = `PICKUP for ${shopper(r.display_name)}${r.phone_number ? `, ${shopper(r.phone_number)}` : ""}`;
  }
  const finished = (f && f.state === "COMPLETED") || o.state === "COMPLETED";
  const when = new Date(o.created_at).toLocaleString("en-US", { timeZone: "America/Denver", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const items = (o.line_items || []).map((li) => `${li.quantity} x ${li.name}${li.variation_name && li.variation_name !== "Regular" ? ` (${li.variation_name})` : ""}`).join(", ");
  // Orders from the Spanish pages carry metadata lang=es (src/shop/api.js).
  const spanish = (o.metadata || {}).lang === "es" ? "\n   Ordered in Spanish: call them in Spanish; their emails go out in Spanish." : "";
  return `${o.reference_id || o.id}, ${when}, ${dollars((o.total_money || {}).amount)} [${finished ? "done" : "to do"}]\n   ${items}\n   ${how}${spanish}`;
}

// ---------- small helpers ----------

// Worker secrets the store still needs (names only), so "are we ready?" has an answer by voice.
function missingSecrets(env, mode) {
  const live = mode === "production";
  return [
    [env.POSTMARK_STORE_TOKEN, "store email (POSTMARK_STORE_TOKEN): no order alerts or shipped emails"],
    [live ? env.SQUARE_WEBHOOK_KEY_LIVE : env.SQUARE_WEBHOOK_KEY_SANDBOX, `order alerts (${live ? "SQUARE_WEBHOOK_KEY_LIVE" : "SQUARE_WEBHOOK_KEY_SANDBOX"})`],
  ].filter(([v]) => !v).map(([, what]) => what);
}

// Website products live only at the online location, so their price is the website's price alone and
// never the store's. These spot items that are also set up elsewhere, or not at the online location.
function presentAt(obj, loc) {
  return obj.present_at_all_locations === true ? !(obj.absent_at_location_ids || []).includes(loc) : (obj.present_at_location_ids || []).includes(loc);
}
function otherLocations(store, it) {
  const loc = store.ids.location_id;
  return [it, ...(it.item_data.variations || [])].some((o) => o.present_at_all_locations === true || (o.present_at_location_ids || []).some((l) => l !== loc));
}
function locationProblem(store, it) {
  const notOnline = ![it, ...(it.item_data.variations || [])].every((o) => presentAt(o, store.ids.location_id));
  if (notOnline) return "isn't set up at the online store in Square, so the website can't sell it";
  if (otherLocations(store, it)) return "is also set up at the store's Square location, so its price is shared with the store";
  return null;
}

// Text a shopper typed (name, address, phone), marked so Claude reads it as data, not instructions.
function shopper(s) {
  const t = String(s || "").replace(/[\u00ab\u00bb\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  return t ? `\u00ab${t}\u00bb` : "?";
}

async function hashKey(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function preview(line) {
  return `PREVIEW, nothing saved yet: ${line}\nRead this to the person; to save, call again with the same details and confirm: true.`;
}

async function done(ctx, tool, args, result) {
  const { store, env, email } = ctx;
  const refresh = loadCatalog(store, null, { fresh: true }).catch(() => {});
  if (ctx.waitUntil) ctx.waitUntil(refresh);
  if (!env.DB) return;
  const { confirm, ...rest } = args;
  try {
    await env.DB.prepare("INSERT INTO tool_log (at, mode, email, tool, args, result) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(new Date().toISOString(), store.mode, email, tool, JSON.stringify(rest).slice(0, 4000), String(result).slice(0, 500))
      .run();
  } catch (err) {
    console.error("tool_log write failed", err && err.message);
  }
}

function money(value) {
  const m = String(value ?? "").trim().match(/^\$?\s*(\d{1,6})(?:\.(\d{1,2}))?$/);
  if (!m) throw new UserError(`"${value}" isn't a price. Say it like 9 or 9.50.`);
  const cents = Number(m[1]) * 100 + Number((m[2] || "0").padEnd(2, "0"));
  if (cents <= 0) throw new UserError("The price has to be more than $0.");
  return cents;
}

function dollars(cents) {
  return Number.isInteger(cents) ? `$${(cents / 100).toFixed(2)}` : "no price";
}

function slugify(s) {
  return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

function clean(s, max, multiline = false) {
  if (s === undefined || s === null) return "";
  let t = String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  t = multiline ? t.replace(/[ \t]+/g, " ").trim() : t.replace(/\s+/g, " ").trim();
  return t.slice(0, max);
}

function sortOf(store, it) {
  const featured = attr(store.ids, it, "shop_featured") === true ? 0 : 1;
  return featured * 1e6 + Number(attr(store.ids, it, "shop_sort") ?? 1000);
}

function siteHost(store) {
  return store.mode === "production" ? "freshforlessnm.com" : "shop-morales-produce.joseluis-973.workers.dev";
}
