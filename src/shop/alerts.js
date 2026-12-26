// Order alerts: Square calls POST /api/shop/square-webhook when a payment changes. When a website
// order (online location, source "Fresh For Less website") is paid, the Worker records it in D1 once
// and emails the family the order: what to pack, ship-to address or pickup name, and stock left.
//
// Needs (per Square account; the live store uses the _LIVE ones, every other host the _SANDBOX ones):
//   SQUARE_WEBHOOK_KEY_LIVE / SQUARE_WEBHOOK_KEY_SANDBOX  (secrets) signature key of the Square
//                                                         webhook subscription for this URL
//   DB                     (D1 binding) table web_orders, see migrations/
//   POSTMARK_STORE_TOKEN   (secret)   token of the store's own Postmark server, separate from the
//                                    wholesale inquiry mail
//   ORDER_ALERT_TO / ORDER_ALERT_FROM (vars) who gets the alert, and the store sender
// Without the webhook key the endpoint answers 200 and does nothing (logged); without the email
// settings orders are still recorded and the alert is skipped (logged). Square sends every payment of
// the account here, the ERP's invoice payments too: those are dropped on their location id unread.
//
// Shipped emails: on order.fulfillment.updated, when a website order's shipment is marked COMPLETED
// with a tracking number (by the voice tools, shop.py fulfill or the Square Dashboard), the customer
// gets a "your order is on its way" email with the tracking link, once (D1 table order_emails).
// The ERP's orders arrive here too and are dropped on their location id unread.

import { orderTasks, closeTasks, safely } from "./tasks.js";
import { storeFor, square } from "./square.js";

const ORDER_SOURCE = "Fresh For Less website";
const EVENTS = new Set(["payment.created", "payment.updated", "order.fulfillment.updated"]);

export async function handleSquareWebhook(request, env, ctx) {
  const store = storeFor(request, env);
  const key = store.mode === "production" ? env.SQUARE_WEBHOOK_KEY_LIVE : env.SQUARE_WEBHOOK_KEY_SANDBOX;
  if (!key || !env.DB || !store.token) {
    // Answer 200 so Square doesn't keep retrying every payment (the ERP's too) before setup is done.
    console.error("square webhook: order alerts not set up for", store.mode);
    return text(200, "Order alerts are not set up.");
  }

  const body = await request.text();
  const signature = request.headers.get("x-square-hmacsha256-signature") || "";
  if (!(await validSignature(key, request.url, body, signature))) return text(401, "Bad signature.");

  let event;
  try {
    event = JSON.parse(body);
  } catch {
    return text(400, "Bad JSON.");
  }
  if (!EVENTS.has(event.type)) return text(200, "Ignored.");
  if (event.type === "order.fulfillment.updated") return shippedNotice(event, env, store);
  const payment = ((event.data || {}).object || {}).payment || {};
  // Only completed payments at the online location; the ERP's invoice payments are at another location.
  if (payment.status !== "COMPLETED" || !payment.order_id || payment.location_id !== store.ids.location_id) {
    return text(200, "Ignored.");
  }

  const { order } = await square(store, "GET", `/v2/orders/${encodeURIComponent(payment.order_id)}`);
  if (!order || order.location_id !== store.ids.location_id || (order.source || {}).name !== ORDER_SOURCE) {
    return text(200, "Ignored.");
  }

  const f = fulfillment(order);
  const delivery = f && f.type === "SHIPMENT" ? "ship" : "pickup";
  const inserted = await env.DB.prepare(
    "INSERT OR IGNORE INTO web_orders (order_id, mode, reference, total_cents, delivery, paid_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(order.id, store.mode, order.reference_id || null, (order.total_money || {}).amount ?? null, delivery, new Date().toISOString())
    .run();
  // A new order goes on the store's to-do list (and low stock becomes a restock task), email or not.
  let stock = null;
  if (inserted.meta && inserted.meta.changes) {
    stock = await stockLeft(store, order).catch((err) => (console.error("stock lookup failed", err && err.message), {}));
    await safely("order tasks", () => orderTasks(env, store, order, stock));
  }
  if (!env.POSTMARK_STORE_TOKEN || !env.ORDER_ALERT_TO || !env.ORDER_ALERT_FROM) {
    console.log("order alert skipped (email not set up)", store.mode, order.reference_id, order.id, inserted.meta && inserted.meta.changes);
    return text(200, "Recorded; email not set up.");
  }

  // Claim the alert so two webhook calls for the same order can't both email it.
  // A "sending" mark older than 10 minutes was left by a run that died: Square's retry may take it over.
  const claim = await env.DB.prepare("UPDATE web_orders SET alert_sent_at = ? WHERE order_id = ? AND (alert_sent_at IS NULL OR (alert_sent_at LIKE 'sending %' AND alert_sent_at < ?))")
    .bind(`sending ${new Date().toISOString()}`, order.id, staleSending())
    .run();
  if (!claim.meta || claim.meta.changes === 0) return text(200, "Already sent.");

  if (!stock) {
    try {
      stock = await stockLeft(store, order);
    } catch (err) {
      console.error("stock lookup failed", err && err.message);
      stock = {};
    }
  }
  const sent = await sendAlert(env, store, order, stock);
  if (!sent) {
    await env.DB.prepare("UPDATE web_orders SET alert_sent_at = NULL WHERE order_id = ?").bind(order.id).run();
    return text(502, "Email failed; Square will retry.");
  }
  await env.DB.prepare("UPDATE web_orders SET alert_sent_at = ? WHERE order_id = ?").bind(new Date().toISOString(), order.id).run();
  return text(200, "Sent.");
}

// Square signs notification URL + raw body with the subscription's signature key (HMAC-SHA256, base64).
export async function validSignature(key, url, body, signature) {
  if (!signature) return false;
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(url + body)));
  const expected = btoa(String.fromCharCode(...mac));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

function fulfillment(order) {
  return (order.fulfillments || []).find((f) => f.type === "SHIPMENT" || f.type === "PICKUP") || null;
}

async function stockLeft(store, order) {
  const ids = [...new Set((order.line_items || []).map((li) => li.catalog_object_id).filter(Boolean))];
  if (!ids.length) return {};
  const d = await square(store, "POST", "/v2/inventory/counts/batch-retrieve", {
    catalog_object_ids: ids,
    location_ids: [store.ids.location_id],
    states: ["IN_STOCK"],
  });
  const out = Object.fromEntries(ids.map((id) => [id, 0]));
  for (const c of d.counts || []) out[c.catalog_object_id] = Math.max(0, Math.floor(Number(c.quantity) || 0));
  return out;
}

export function alertMessage(store, order, stock) {
  const money = (m) => `$${(((m || {}).amount || 0) / 100).toFixed(2)}`;
  const f = fulfillment(order);
  const ship = f && f.type === "SHIPMENT";
  const det = (f && (ship ? f.shipment_details : f.pickup_details)) || {};
  const r = det.recipient || {};
  const a = r.address || {};
  const ref = order.reference_id || order.id;
  const test = store.mode === "production" ? "" : "[TEST] ";
  const items = (order.line_items || []).map((li) => {
    const left = li.catalog_object_id in stock ? `  (${stock[li.catalog_object_id]} left online)` : "";
    return `${li.quantity} x ${li.name}${li.variation_name ? ` (${li.variation_name})` : ""}  ${money(li.total_money)}${left}`;
  });
  const fees = (order.service_charges || []).map((s) => `${s.name}  ${money(s.total_money || s.amount_money)}`);
  const who = [r.display_name, r.phone_number, r.email_address].filter(Boolean).join(" | ");
  const where = ship
    ? ["SHIP TO:", r.display_name, a.address_line_1, a.address_line_2, `${a.locality || ""}, ${a.administrative_district_level_1 || ""} ${a.postal_code || ""}`.trim()].filter(Boolean)
    : ["STORE PICKUP for:", who || "(no name given)"];
  const lowStock = Object.values(stock).some((n) => n <= 3);
  const lines = [
    `New website order ${ref}: ${money(order.total_money)}, ${ship ? "SHIP" : "PICKUP"}`,
    "",
    ...items,
    ...fees,
    `Total paid: ${money(order.total_money)}`,
    "",
    ...where,
    ...(ship && who ? ["", `Customer: ${who}`] : []),
    "",
    ship
      ? 'Pack it, then buy the label in Pirate Ship. Tell Claude "make the Pirate Ship list", and when it ships "' + ref + ' shipped, tracking ...".'
      : 'Set it aside at the counter. When they pick it up, tell Claude "' + ref + ' was picked up".',
    ...(lowStock ? ["", "Heads up: stock is running low on this item."] : []),
    ...(spanish(order) ? ["", "Ordered from the Spanish site: they may prefer Spanish when you call. Their shipping email goes out in Spanish."] : []),
  ];
  return {
    subject: `${test}${ship ? "Ship" : "Pickup"} order ${ref}: ${money(order.total_money)} - ${(order.line_items || []).map((li) => `${li.quantity} x ${li.name}`).join(", ")}`.slice(0, 150),
    text: lines.join("\n") + "\n",
  };
}

async function sendAlert(env, store, order, stock) {
  const { subject, text: body } = alertMessage(store, order, stock);
  try {
    const res = await fetch(env.POSTMARK_API_URL || "https://api.postmarkapp.com/email", {
      method: "POST",
      headers: { "X-Postmark-Server-Token": env.POSTMARK_STORE_TOKEN, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        From: env.ORDER_ALERT_FROM,
        To: env.ORDER_ALERT_TO.split(",").map((s) => s.trim()).filter(Boolean).join(", "),
        Subject: subject,
        TextBody: body,
        MessageStream: env.ORDER_ALERT_STREAM || "outbound",
        Tag: "store-order-alert",
      }),
    });
    if (!res.ok) console.error("Postmark error", res.status, await res.text());
    return res.ok;
  } catch (err) {
    console.error("Postmark request failed", err && err.message);
    return false;
  }
}

async function shippedNotice(event, env, store) {
  const u = ((event.data || {}).object || {}).order_fulfillment_updated || {};
  if (u.location_id !== store.ids.location_id || !u.order_id) return text(200, "Ignored.");
  if (!(u.fulfillment_update || []).some((x) => x.new_state === "COMPLETED")) return text(200, "Ignored.");

  const { order } = await square(store, "GET", `/v2/orders/${encodeURIComponent(u.order_id)}`);
  if (!order || order.location_id !== store.ids.location_id || (order.source || {}).name !== ORDER_SOURCE) return text(200, "Ignored.");
  // Shipped or picked up: the order's to-do task is done (src/shop/tasks.js).
  if ((order.fulfillments || []).some((x) => x.state === "COMPLETED")) await safely("order close", () => closeTasks(env, store.mode, "order", order.id, "Square"));
  const f = (order.fulfillments || []).find((x) => x.type === "SHIPMENT" && x.state === "COMPLETED");
  const det = (f && f.shipment_details) || {};
  if (!f || !det.tracking_number) return text(200, "Ignored: not a shipped order with tracking.");

  let email = (det.recipient || {}).email_address || "";
  if (!email) {
    for (const t of order.tenders || []) {
      try {
        const { payment } = await square(store, "GET", `/v2/payments/${encodeURIComponent(t.payment_id || t.id)}`);
        if (payment && payment.buyer_email_address) {
          email = payment.buyer_email_address;
          break;
        }
      } catch (err) {
        console.error("shipped email: payment lookup failed", err && err.message);
      }
    }
  }
  if (!email) {
    console.log("shipped email skipped: no customer email", store.mode, order.reference_id);
    return text(200, "No customer email.");
  }
  if (!env.POSTMARK_STORE_TOKEN || !env.ORDER_ALERT_FROM) {
    console.log("shipped email skipped (email not set up)", store.mode, order.reference_id);
    return text(200, "Email not set up.");
  }

  await env.DB.prepare("DELETE FROM order_emails WHERE order_id = ? AND kind = 'shipped' AND sent_at LIKE 'sending %' AND sent_at < ?")
    .bind(order.id, staleSending())
    .run();
  const claim = await env.DB.prepare("INSERT OR IGNORE INTO order_emails (order_id, kind, mode, sent_at) VALUES (?, 'shipped', ?, ?)")
    .bind(order.id, store.mode, `sending ${new Date().toISOString()}`)
    .run();
  if (!claim.meta || claim.meta.changes === 0) return text(200, "Already sent.");

  const { subject, text: body } = shippedMessage(store, order, f);
  let ok = false;
  try {
    const res = await fetch(env.POSTMARK_API_URL || "https://api.postmarkapp.com/email", {
      method: "POST",
      headers: { "X-Postmark-Server-Token": env.POSTMARK_STORE_TOKEN, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        From: env.ORDER_ALERT_FROM,
        To: email,
        ...(env.STORE_REPLY_TO ? { ReplyTo: env.STORE_REPLY_TO } : {}),
        Subject: subject,
        TextBody: body,
        MessageStream: env.ORDER_ALERT_STREAM || "outbound",
        Tag: "store-order-shipped",
      }),
    });
    ok = res.ok;
    if (!ok) console.error("Postmark error (shipped email)", res.status, (await res.text()).slice(0, 300));
  } catch (err) {
    console.error("Postmark request failed (shipped email)", err && err.message);
  }
  if (!ok) {
    await env.DB.prepare("DELETE FROM order_emails WHERE order_id = ? AND kind = 'shipped'").bind(order.id).run();
    return text(502, "Email failed; Square will retry.");
  }
  await env.DB.prepare("UPDATE order_emails SET sent_at = ? WHERE order_id = ? AND kind = 'shipped'").bind(new Date().toISOString(), order.id).run();
  return text(200, "Shipped email sent.");
}

const TRACKING_LINKS = {
  USPS: (n) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(n)}`,
  UPS: (n) => `https://www.ups.com/track?tracknum=${encodeURIComponent(n)}`,
  FEDEX: (n) => `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(n)}`,
};

export function shippedMessage(store, order, f) {
  const det = f.shipment_details || {};
  const r = det.recipient || {};
  const first = (r.display_name || "").trim().split(/\s+/)[0];
  const ref = order.reference_id || order.id;
  const carrier = (det.carrier || "USPS").trim();
  const link = (TRACKING_LINKS[carrier.toUpperCase().replace(/\s+/g, "")] || (() => ""))(det.tracking_number);
  const items = (order.line_items || []).map((li) => `  ${li.quantity} x ${li.name}${li.variation_name && li.variation_name !== "Regular" ? ` (${li.variation_name})` : ""}`);
  const a = r.address || {};
  const to = [a.address_line_1, a.address_line_2, `${a.locality || ""}, ${a.administrative_district_level_1 || ""} ${a.postal_code || ""}`.trim()].filter((x) => x && x !== ",");
  const test = store.mode === "production" ? "" : "[TEST] ";
  if (spanish(order)) {
    const es = [
      `Hola${first ? ` ${first}` : ""},`,
      "",
      `Buenas noticias: su pedido de Fresh For Less ${ref} ya está empacado y en camino.`,
      "",
      ...items,
      "",
      `Número de rastreo (${carrier}): ${det.tracking_number}`,
      ...(link ? [`Rastréelo aquí: ${link}`] : []),
      ...(to.length ? ["", "Se envía a:", ...to.map((x) => `  ${x}`)] : []),
      "",
      "Normalmente llega en 2 a 5 días hábiles. Si algo llega dañado o no está bien, llámenos dentro de 7 días y se lo arreglamos.",
      "",
      "Gracias por apoyar a nuestra tienda familiar.",
      "",
      "La familia Morales",
      "Fresh For Less, 102-B Sheriff's Posse Rd, Bernalillo, NM",
      "(505) 717-5380  |  freshforlessnm.com/es/",
    ];
    return { subject: `${test}Su pedido de Fresh For Less ${ref} va en camino`, text: es.join("\n") + "\n" };
  }
  const lines = [
    `Hi${first ? ` ${first}` : ""},`,
    "",
    `Good news: your Fresh For Less order ${ref} is packed and on its way.`,
    "",
    ...items,
    "",
    `Tracking (${carrier}): ${det.tracking_number}`,
    ...(link ? [`Track it here: ${link}`] : []),
    ...(to.length ? ["", "Shipping to:", ...to.map((x) => `  ${x}`)] : []),
    "",
    "It usually arrives in 2 to 5 business days. If anything shows up damaged or isn't right, give us a call within 7 days and we'll make it right.",
    "",
    "Thank you for supporting our family store.",
    "",
    "The Morales family",
    "Fresh For Less, 102-B Sheriff's Posse Rd, Bernalillo, NM",
    "(505) 717-5380  |  freshforlessnm.com",
  ];
  return { subject: `${test}Your Fresh For Less order ${ref} is on its way`, text: lines.join("\n") + "\n" };
}

// Set on orders placed from the Spanish pages (src/shop/api.js checkout).
function spanish(order) {
  return Boolean(order && order.metadata && order.metadata.lang === "es");
}

function staleSending() {
  return `sending ${new Date(Date.now() - 10 * 60 * 1000).toISOString()}`;
}

function text(status, body) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}
