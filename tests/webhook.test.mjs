// Square webhook (src/shop/alerts.js): signature, filters that keep the ERP's payments and orders out,
// the order alert to Paloma, the customer's shipped email (English and Spanish), each sent once.
// Square itself is a stand-in here: requests to the Sandbox API are answered from fake orders.
import { makeDb, postmark, caller, ok, done } from "./lib.mjs";

const LOC = "LQVR5ZASXRYT3"; // Sandbox online location (scripts/shop/config.json)
const ERP_LOC = "LERPWAREHOUSE";
const line = { catalog_object_id: "VAR1", quantity: "2", name: "Hatch Red Chile Pods", variation_name: "14 oz", total_money: { amount: 2000 } };
const recipient = { display_name: "Ana Prueba", email_address: "ana@example.com", phone_number: "5055550100", address: { address_line_1: "1 Main St", locality: "Bernalillo", administrative_district_level_1: "NM", postal_code: "87004" } };
const web = (id, extra) => ({ id, location_id: LOC, source: { name: "Fresh For Less website" }, reference_id: `WEB-${id}`, line_items: [line], total_money: { amount: 2899 }, ...extra });
const shipment = (state, tracking) => [{ type: "SHIPMENT", state, shipment_details: { recipient, carrier: "USPS", ...(tracking ? { tracking_number: tracking } : {}) } }];
const ORDERS = {
  SHIP1: web("SHIP1", { fulfillments: shipment("PROPOSED") }),
  PICK1: web("PICK1", { fulfillments: [{ type: "PICKUP", state: "PROPOSED", pickup_details: { recipient: { display_name: "Joe Pickup", phone_number: "5055550101" } } }] }),
  ERPSRC: { ...web("ERPSRC"), source: { name: "Morales Produce" } },
  DONE_EN: web("DONE_EN", { fulfillments: shipment("COMPLETED", "9400111899223456789012") }),
  DONE_ES: web("DONE_ES", { metadata: { lang: "es" }, fulfillments: shipment("COMPLETED", "9400111899223456789013") }),
  NOTRACK: web("NOTRACK", { fulfillments: shipment("COMPLETED") }),
  PICKDONE: web("PICKDONE", { fulfillments: [{ type: "PICKUP", state: "COMPLETED", pickup_details: {} }] }),
};
const realFetch = globalThis.fetch;
const squareCalls = [];
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url;
  if (!url.startsWith("https://connect.squareupsandbox.com/")) return realFetch(input, init);
  squareCalls.push(url);
  const m = url.match(/\/v2\/orders\/([^/?]+)/);
  if (m) return Response.json(ORDERS[decodeURIComponent(m[1])] ? { order: ORDERS[decodeURIComponent(m[1])] } : { errors: [{ code: "NOT_FOUND" }] }, { status: ORDERS[decodeURIComponent(m[1])] ? 200 : 404 });
  if (url.includes("/v2/inventory/counts/batch-retrieve")) return Response.json({ counts: [{ catalog_object_id: "VAR1", quantity: "3" }] });
  return Response.json({ errors: [{ code: "UNEXPECTED", detail: url }] }, { status: 400 });
};

const { db, DB } = makeDb();
const pm = await postmark();
const KEY = "test-signature-key";
const env = { DB, SQUARE_TOKEN_SANDBOX: "proxy-injected", SQUARE_WEBHOOK_KEY_SANDBOX: KEY, POSTMARK_STORE_TOKEN: "pm-store", ORDER_ALERT_TO: "paloma@example.com", ORDER_ALERT_FROM: "Fresh For Less Orders <orders@example.com>", POSTMARK_API_URL: pm.url, ASSETS: { fetch: () => new Response("") } };
const call = caller(env);
const HOOK = "https://test.example.workers.dev/api/shop/square-webhook";
async function sign(body, key = KEY) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Buffer.from(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(HOOK + body))).toString("base64");
}
async function hook(type, object, key) {
  const body = JSON.stringify({ type, event_id: crypto.randomUUID(), data: { object } });
  const r = await call("/api/shop/square-webhook", { method: "POST", body, headers: { "x-square-hmacsha256-signature": await sign(body, key) } });
  return { status: r.status, text: await r.text() };
}
const paid = (order_id, extra) => hook("payment.updated", { payment: { status: "COMPLETED", order_id, location_id: LOC, ...extra } });
const shipped = (order_id, extra) => hook("order.fulfillment.updated", { order_fulfillment_updated: { order_id, location_id: LOC, fulfillment_update: [{ new_state: "COMPLETED" }], ...extra } });

// Filters
let r = await hook("payment.updated", { payment: { status: "COMPLETED", order_id: "SHIP1", location_id: LOC } }, "wrong-key");
ok("bad signature: 401", r.status === 401);
r = await paid("SHIP1", { location_id: ERP_LOC });
ok("payment at another location (the ERP's): ignored without reading it", r.text === "Ignored." && squareCalls.length === 0);
r = await paid("SHIP1", { status: "APPROVED" });
ok("payment not completed: ignored", r.text === "Ignored.");
r = await hook("order.created", { order: {} });
ok("other event types: ignored", r.text === "Ignored.");
r = await paid("ERPSRC");
ok("order not from the website: ignored, not recorded", r.text === "Ignored." && db.prepare("SELECT COUNT(*) n FROM web_orders").get().n === 0);

// Order alert
pm.failNext = true;
r = await paid("SHIP1");
ok("alert email fails: 502 so Square retries", r.status === 502 && pm.mails.length === 0);
r = await paid("SHIP1");
const alert = pm.mails[0] || {};
ok("retry sends the alert to Paloma from the store's Postmark", r.text === "Sent." && alert.To === "paloma@example.com" && alert.token === "pm-store");
ok("alert: [TEST], ship-to, stock left, low-stock note", /^\[TEST\] Ship order WEB-SHIP1/.test(alert.Subject) && /SHIP TO:/.test(alert.TextBody) && /3 left online/.test(alert.TextBody) && /running low/.test(alert.TextBody));
r = await hook("payment.created", { payment: { status: "COMPLETED", order_id: "SHIP1", location_id: LOC } });
ok("same order again: already sent, no second email", r.text === "Already sent." && pm.mails.length === 1);
r = await paid("PICK1");
ok("pickup order alert", /Pickup order WEB-PICK1/.test(pm.mails[1].Subject) && /STORE PICKUP for:/.test(pm.mails[1].TextBody) && /Joe Pickup/.test(pm.mails[1].TextBody));
ok("both recorded once in D1", db.prepare("SELECT COUNT(*) n FROM web_orders WHERE alert_sent_at NOT LIKE 'sending %'").get().n === 2);
db.exec("UPDATE web_orders SET alert_sent_at = 'sending 2000-01-01T00:00:00.000Z' WHERE order_id = 'PICK1'");
r = await paid("PICK1");
ok("a stuck 'sending' mark older than 10 minutes is taken over", r.text === "Sent.");

// Shipped email
pm.mails.length = 0;
r = await shipped("DONE_EN", { location_id: ERP_LOC });
ok("shipment at another location: ignored", r.text === "Ignored.");
r = await shipped("DONE_EN", { fulfillment_update: [{ new_state: "PREPARED" }] });
ok("not completed yet: ignored", r.text === "Ignored.");
r = await shipped("PICKDONE");
ok("pickup order completed: no shipped email", /not a shipped order/.test(r.text));
r = await shipped("NOTRACK");
ok("shipped without tracking: no email", /not a shipped order/.test(r.text));
r = await shipped("ERPSRC");
ok("ERP order: ignored", r.text === "Ignored.");
ok("no emails so far", pm.mails.length === 0);
pm.failNext = true;
r = await shipped("DONE_EN");
ok("shipped email fails: 502", r.status === 502);
r = await shipped("DONE_EN");
let m = pm.mails[0] || {};
ok("English shipped email to the customer with the USPS link", m.To === "ana@example.com" && /is on its way/.test(m.Subject) && /tools\.usps\.com.*9400111899223456789012/.test(m.TextBody) && /^Hi Ana,/.test(m.TextBody));
r = await shipped("DONE_EN");
ok("shipped email sent once", r.text === "Already sent." && pm.mails.length === 1);
r = await shipped("DONE_ES");
m = pm.mails[1] || {};
ok("Spanish order: shipped email in Spanish", /va en camino/.test(m.Subject) && /^Hola Ana,/.test(m.TextBody) && /Rastréelo aquí: https:\/\/tools\.usps\.com/.test(m.TextBody));
ORDERS.SHIP2 = web("SHIP2", { metadata: { lang: "es" }, fulfillments: shipment("PROPOSED") });
r = await paid("SHIP2");
ok("Spanish order: the alert tells Paloma", /Spanish site/.test(pm.mails[2].TextBody));

// Not set up
delete env.SQUARE_WEBHOOK_KEY_SANDBOX;
r = await paid("SHIP1");
ok("without the signature key: 200, does nothing", r.status === 200 && /not set up/.test(r.text));

done(pm.close);
