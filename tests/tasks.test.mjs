// The store's to-do list (src/shop/tasks.js): tasks opened by orders, low stock, wholesale
// inquiries and customer email; closed by Square; the voice tools; and the hourly run (Square
// check, 8 am list, reminders). Square is a stand-in; times are fixed by writing them to the database.
import { makeDb, postmark, caller, ok, done, worker } from "./lib.mjs";

const LIVE = "https://freshforlessnm.com";
const LOC = "L1F1K6YZGDD8Y"; // production online location (scripts/shop/config.json)
const line = (id, name) => ({ catalog_object_id: id, quantity: "1", name, variation_name: "14 oz", total_money: { amount: 1000 } });
const ship = (state) => [{ type: "SHIPMENT", state, shipment_details: { recipient: { display_name: "Ana Prueba", email_address: "ana@example.com", address: { locality: "Albuquerque", administrative_district_level_1: "NM" } }, carrier: "USPS", ...(state === "COMPLETED" ? { tracking_number: "9400100000000000000001" } : {}) } }];
const ORDERS = {
  O1: { id: "O1", location_id: LOC, source: { name: "Fresh For Less website" }, reference_id: "WEB-AAAA1111", line_items: [line("LOW", "Hatch Red Chile Pods"), line("PLENTY", "Chile Powder")], total_money: { amount: 2899 }, fulfillments: ship("PROPOSED") },
  O2: { id: "O2", location_id: LOC, source: { name: "Fresh For Less website" }, reference_id: "WEB-BBBB2222", metadata: { lang: "es" }, line_items: [line("PLENTY", "Chile Powder")], total_money: { amount: 1000 }, fulfillments: [{ type: "PICKUP", state: "PROPOSED", pickup_details: { recipient: { display_name: "Joe Pickup", phone_number: "5055550101" } } }] },
};
const STOCK = { LOW: 2, PLENTY: 40 };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url;
  if (!/^https:\/\/connect\.squareup(sandbox)?\.com\//.test(url)) return realFetch(input, init);
  if (url.includes("/v2/orders/batch-retrieve")) {
    const ids = JSON.parse(init.body).order_ids;
    return Response.json({ orders: ids.map((id) => ORDERS[id]).filter(Boolean) });
  }
  if (url.includes("/v2/catalog/list")) return Response.json({ objects: [] });
  if (url.includes("/v2/orders/search")) return Response.json({ orders: [] });
  const m = url.match(/\/v2\/orders\/([^/?]+)$/);
  if (m) return ORDERS[m[1]] ? Response.json({ order: ORDERS[m[1]] }) : Response.json({ errors: [] }, { status: 404 });
  if (url.includes("/v2/inventory/counts/batch-retrieve")) {
    const ids = JSON.parse(init.body).catalog_object_ids;
    return Response.json({ counts: ids.map((id) => ({ catalog_object_id: id, quantity: String(STOCK[id] ?? 0) })) });
  }
  return Response.json({ errors: [{ code: "UNEXPECTED", detail: url }] }, { status: 400 });
};

const { db, DB } = makeDb();
const pm = await postmark();
const KEY = "live-key";
const env = {
  DB,
  SQUARE_TOKEN_LIVE: "stand-in",
  SQUARE_WEBHOOK_KEY_LIVE: KEY,
  POSTMARK_STORE_TOKEN: "pm-store",
  POSTMARK_SERVER_TOKEN: "pm-wholesale",
  ORDER_ALERT_TO: "paloma@example.com",
  ORDER_ALERT_FROM: "Orders <orders@example.com>",
  INQUIRY_TO: "jl@example.com",
  INQUIRY_FROM: "Web <web@example.com>",
  POSTMARK_API_URL: pm.url,
  SHOP_TOOLS_USERS: "paloma@example.com,jl@example.com",
  TASK_PEOPLE: "Paloma=paloma@example.com, JL=jl@example.com, Cris, Tío Jorge",
  EMAIL_FORWARD_TO: "jl@example.com,paloma@example.com",
  TASK_STORE: "Paloma",
  TASK_WHOLESALE: "JL",
  TASK_ESCALATE: "JL",
  CHECKOUT_LIMIT: { async limit() { return { success: true }; } },
  ASSETS: { fetch: () => new Response("") },
};
const call = caller(env, LIVE);
const task = (where, ...b) => db.prepare(`SELECT * FROM tasks WHERE ${where}`).get(...b);
const tasks = () => db.prepare("SELECT * FROM tasks ORDER BY id").all();

async function hook(type, object) {
  const body = JSON.stringify({ type, event_id: crypto.randomUUID(), data: { object } });
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Buffer.from(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(LIVE + "/api/shop/square-webhook" + body))).toString("base64");
  return (await call("/api/shop/square-webhook", { method: "POST", body, headers: { "x-square-hmacsha256-signature": sig } })).text();
}
const paid = (id) => hook("payment.updated", { payment: { status: "COMPLETED", order_id: id, location_id: LOC } });

// ---------- tasks open on their own ----------
await paid("O1");
let t = task("kind = 'order' AND ref = 'O1'");
ok("paid order: 'Ship' task for Paloma, due in a business day", t && t.title === "Ship WEB-AAAA1111" && t.assignee === "Paloma" && t.mode === "production" && t.who === "Ana Prueba, Albuquerque, NM" && t.due_at > t.created_at);
ok("order task lists the items", /1 x Hatch Red Chile Pods \(14 oz\); 1 x Chile Powder/.test(t.detail));
const r1 = task("kind = 'restock' AND ref = 'LOW'");
ok("low stock (2 left): restock task, no reminders", r1 && r1.title === "Restock Hatch Red Chile Pods (14 oz): 2 left online" && !r1.due_at);
ok("plenty of stock: no restock task", !task("kind = 'restock' AND ref = 'PLENTY'"));
await paid("O1");
ok("same order again: no second task", tasks().filter((x) => x.kind === "order").length === 1);
await paid("O2");
t = task("ref = 'O2'");
ok("pickup order from the Spanish site: 'Set aside' task marked Spanish", t.title === "Set aside WEB-BBBB2222 for pickup" && t.lang === "es" && t.who === "Joe Pickup, 5055550101");

const inquiry = (fields, host = LIVE) =>
  caller(env, host)("/api/wholesale-inquiry", { method: "POST", headers: { Accept: "application/json" }, body: new URLSearchParams({ started_at: String(Date.now() - 10000), website: "", business: "Taquería Ana", name: "Ana", phone: "505 555 0101", city: "Bernalillo", type: "Restaurant", details: "Green chile, 2 sacks a week", ...fields }) });
await inquiry({ lang: "es" });
t = task("kind = 'inquiry'");
ok("wholesale inquiry: call-back task for JL, Spanish, with who and what", t && t.title === "Call back a wholesale inquiry" && t.assignee === "JL" && t.lang === "es" && t.who === "Taquería Ana, Ana, 505 555 0101, Bernalillo" && /Green chile/.test(t.detail));
await inquiry({ website: "spam" });
ok("spam inquiry: no task", tasks().filter((x) => x.kind === "inquiry").length === 1);
await inquiry({}, "https://test.example.workers.dev");
ok("inquiry on a test host goes on the TEST list", task("kind = 'inquiry' AND mode = 'sandbox'"));

const mail = (from, headers) => ({ from, to: "hello@freshforlessnm.com", headers: new Headers(headers), forward: async () => {}, setReject() { throw new Error("rejected"); } });
await worker.email(mail("maria@example.com", { From: "Maria Lopez <maria@example.com>", Subject: "=?UTF-8?Q?=C2=BFTienen_ristras=3F?=", "Message-ID": "<m1@example.com>" }), env);
t = task("kind = 'email'");
ok("customer email: 'Answer' task for Paloma with sender and subject", t && t.assignee === "Paloma" && t.who === "Maria Lopez <maria@example.com>: ¿Tienen ristras?");
await worker.email(mail("maria@example.com", { From: "Maria Lopez <maria@example.com>", Subject: "¿Tienen ristras?", "Message-ID": "<m1@example.com>" }), env);
await worker.email(mail("mailer-daemon@example.com", { Subject: "Undeliverable" }), env);
await worker.email(mail("bob@example.com", { Subject: "Out of office", "Auto-Submitted": "auto-replied" }), env);
ok("same message twice, bounces and auto-replies: no more tasks", tasks().filter((x) => x.kind === "email").length === 1);

// ---------- Square closes order tasks ----------
ORDERS.O1 = { ...ORDERS.O1, fulfillments: ship("COMPLETED") };
await hook("order.fulfillment.updated", { order_fulfillment_updated: { order_id: "O1", location_id: LOC, fulfillment_update: [{ new_state: "COMPLETED" }] } });
t = task("ref = 'O1'");
ok("order shipped (webhook): its task is done, by Square", t.status === "done" && t.done_by === "Square");

// ---------- voice tools ----------
const CB = "https://claude.ai/api/mcp/auth_callback";
async function signIn(email) {
  const client = await (await call("/api/shop/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: [CB] }) })).json();
  const verifier = "v".repeat(43);
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  const page = await (await call("/api/shop/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: CB, state: "s", code_challenge: challenge, code_challenge_method: "S256" }))).text();
  const pending = page.match(/name="pending" value="([^"]+)"/)[1];
  const post = (f) => call("/api/shop/oauth/authorize", { method: "POST", body: new URLSearchParams(f) });
  await post({ pending, step: "email", email });
  const back = (await post({ pending, step: "code", code: pm.mails.at(-1).TextBody.match(/\b(\d{6})\b/)[1] })).headers.get("Location");
  return (await (await call("/api/shop/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: new URL(back).searchParams.get("code"), redirect_uri: CB, client_id: client.client_id, code_verifier: verifier }) })).json()).access_token;
}
const paloma = await signIn("paloma@example.com");
const tool = async (name, args = {}, token = paloma) => {
  const res = await call("/api/shop/mcp", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const b = await res.json();
  return { text: b.result.content[0].text, err: Boolean(b.result.isError) };
};

let v = await tool("shop_tasks");
ok("shop_tasks: the open list, live store only", /^4 open:/.test(v.text) && !/TEST/.test(v.text) && !/WEB-AAAA1111/.test(v.text), v.text);
ok("customer text comes back inside « »", /«Taquería Ana, Ana, 505 555 0101, Bernalillo»/.test(v.text) && /«Maria Lopez <maria@example.com>: ¿Tienen ristras\?»/.test(v.text));
ok("Spanish customers are flagged", /Set aside WEB-BBBB2222 for pickup «Joe Pickup, 5055550101» \(Paloma; today, Spanish\)/.test(v.text), v.text);
v = await tool("shop_tasks", { person: "me" });
ok("'my' tasks: only Paloma's", /^3 open for Paloma/.test(v.text) && !/wholesale/.test(v.text), v.text);
v = await tool("shop_tasks", { person: "Bob" });
ok("unknown person: says who's on the team", v.err && /Paloma, JL, Cris, Tío Jorge/.test(v.text));
const inq = task("kind = 'inquiry' AND mode = 'production'");
v = await tool("shop_tasks", { task: String(inq.id) });
ok("one task in full: details marked as data, Spanish note", /details: «Type: Restaurant \| Green chile/.test(v.text) && /call or write back in Spanish/.test(v.text), v.text);
v = await tool("shop_update_task", { task: "taqueria", assign_to: "cris", note: "Wants Friday delivery" });
ok("hand over + note: PREVIEW first", /^PREVIEW/.test(v.text) && /give it to Cris \(has it now: JL\)/.test(v.text) && task("id = ?", inq.id).assignee === "JL", v.text);
v = await tool("shop_update_task", { task: "taqueria", assign_to: "cris", note: "Wants Friday delivery", confirm: true });
ok("hand over + note saved", /^Saved/.test(v.text) && task("id = ?", inq.id).assignee === "Cris" && db.prepare("SELECT note, by FROM task_notes WHERE task_id = ?").get(inq.id).by === "Paloma");
v = await tool("shop_tasks", { task: String(inq.id) });
ok("the note shows with who wrote it", /note from Paloma: Wants Friday delivery/.test(v.text));
v = await tool("shop_update_task", { task: "WEB-BBBB2222", done: true });
ok("closing an order's task warns it doesn't ship the order", /^PREVIEW/.test(v.text) && /shop_mark_order_done/.test(v.text));
v = await tool("shop_update_task", { task: "restock", done: true, confirm: true });
ok("restock task done by voice", /^Saved/.test(v.text) && task("kind = 'restock'").status === "done" && task("kind = 'restock'").done_by === "Paloma");
v = await tool("shop_update_task", { task: "restock", reopen: true, confirm: true });
ok("and opened again", task("kind = 'restock'").status === "open");
v = await tool("shop_update_task", { task: "a", done: true });
ok("words that match several tasks: asks which number", v.err && /Which number\?/.test(v.text), v.text);
v = await tool("shop_update_task", { task: "999", done: true });
ok("unknown number", v.err && /no task #999/.test(v.text));
v = await tool("shop_add_task", { title: "Call the Santa Ana kitchen about ristras", assign_to: "jorge", due_days: 1 });
ok("add: PREVIEW names the person and the day", /^PREVIEW/.test(v.text) && /for Tío Jorge, due /.test(v.text), v.text);
v = await tool("shop_add_task", { title: "Call the Santa Ana kitchen about ristras", assign_to: "jorge", due_days: 1, note: "Ask for Rudy", confirm: true });
const added = task("kind = 'other'");
ok("add saved: by Paloma, for Tío Jorge, with a note", /^Saved: task #\d+/.test(v.text) && added.assignee === "Tío Jorge" && added.created_by === "Paloma" && added.due_at);
v = await tool("shop_add_task", { title: "Order more pouches", confirm: true });
ok("no one named: it's the asker's", task("title = 'Order more pouches'").assignee === "Paloma");
ok("voice changes are logged", db.prepare("SELECT COUNT(*) n FROM tool_log WHERE tool IN ('shop_add_task', 'shop_update_task')").get().n === 5);

// ---------- the hourly run ----------
const run = async (iso) => {
  const waits = [];
  await worker.scheduled({ scheduledTime: Date.parse(iso) }, env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
};
const sent = () => pm.mails.filter((m) => m.Tag && m.Tag.startsWith("store-todo"));
// Fix the clock: everything open was made Mon Jan 4 2027 at 9 am, due Tue 9 am (Bernalillo, UTC-7).
db.exec("UPDATE tasks SET created_at = '2027-01-04T16:00:00.000Z', due_at = CASE WHEN due_at IS NULL THEN NULL ELSE '2027-01-05T16:00:00.000Z' END WHERE status = 'open'");
db.exec("UPDATE tasks SET done_at = '2027-01-04T17:00:00.000Z' WHERE status = 'done'");
await run("2027-01-05T10:07:00Z"); // 3:07 am
ok("3 am: no emails", sent().length === 0);
await run("2027-01-05T15:07:00Z"); // 8:07 am Tuesday
let d = sent()[0] || {};
if (process.env.SHOW_MAIL) console.log("\n---- " + d.Subject + "\n" + d.TextBody);
ok("8 am: one morning list to everyone with an email", sent().length === 1 && d.To === "paloma@example.com, jl@example.com" && d.token === "pm-store");
ok("morning list: grouped by person, Spanish flagged, how to answer", /^Store to-do: 6 open - Tue, Jan 5/.test(d.Subject) && /PALOMA \(4\)/.test(d.TextBody) && /CRIS \(1\)/.test(d.TextBody) && /TÍO JORGE \(1\)/.test(d.TextBody) && /Spanish/.test(d.TextBody) && /task 12 is done/.test(d.TextBody), d.Subject + "\n" + d.TextBody);
await run("2027-01-05T16:07:00Z"); // 9:07 am: due at 9, so past due now
let r = sent().slice(1);
if (process.env.SHOW_MAIL) console.log("\n---- to " + r[0].To + ": " + r[0].Subject + "\n" + r[0].TextBody);
ok("past due: a reminder to whoever has it", r.length === 1 && r[0].To === "paloma@example.com" && r[0].Tag === "store-todo-reminder", r.map((m) => m.To + " " + m.Subject).join(" | "));
ok("Cris and Tío Jorge have no email: their reminders go to Paloma", /has it: Cris/.test(r[0].TextBody) && /has it: Tío Jorge/.test(r[0].TextBody) && /Past due: 4 store tasks/.test(r[0].Subject), r[0].Subject + "\n" + r[0].TextBody);
await run("2027-01-05T17:07:00Z");
ok("an hour later: no repeat reminder, no second list", sent().length === 2);
await run("2027-01-06T15:07:00Z"); // Wednesday 8:07 am: the morning list
ok("next morning: a new list, marking what's overdue", sent().length === 3 && /4 overdue/.test(sent()[2].Subject), sent()[2] && sent()[2].Subject);
await run("2027-01-06T17:07:00Z"); // 10:07 am, a business day past due
r = sent().slice(3);
ok("a business day past due: second reminder, JL told too", r.some((m) => m.To === "jl@example.com" && /second reminder/.test(m.TextBody)) && r.some((m) => m.To === "paloma@example.com"), r.map((m) => m.To + " " + m.Subject).join(" | "));
await run("2027-01-06T18:07:00Z");
ok("after the second reminder: no more", sent().length === 3 + r.length);
await run("2027-01-07T03:07:00Z"); // 8:07 pm: quiet hours
const before = sent().length;
ORDERS.O2 = { ...ORDERS.O2, fulfillments: [{ ...ORDERS.O2.fulfillments[0], state: "COMPLETED" }] };
await run("2027-01-07T04:07:00Z"); // 9:07 pm
ok("hourly check: an order Square shows done closes its task (missed webhook), even at night", task("ref = 'O2'").status === "done" && task("ref = 'O2'").done_by === "Square" && sent().length === before);

STOCK.LOW = 24; // restocked in the Square app, not by voice
await run("2027-01-07T05:07:00Z");
ok("hourly check: restocked outside the voice tools closes the restock task", task("kind = 'restock'").status === "done" && task("kind = 'restock'").done_by === "Square (restocked)");

// ---------- odds and ends ----------
db.exec("UPDATE tasks SET created_at = '2027-01-09T16:00:00.000Z' WHERE kind = 'other' AND title = 'Order more pouches'"); // a Saturday
v = await tool("shop_update_task", { task: "pouches", due_days: 1 });
ok("due dates skip Sunday", /due (Mon|Tue|Wed|Thu|Fri|Sat)/.test(v.text));
v = await tool("shop_status");
ok("shop_status counts the open tasks", /Store to-do list: \d+ open/.test(v.text), v.text);
delete env.POSTMARK_STORE_TOKEN;
const n = sent().length;
await run("2027-01-08T15:07:00Z");
ok("without the store's email key: no emails, no errors", sent().length === n);

done(pm.close);
