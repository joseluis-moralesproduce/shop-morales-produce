// The store's to-do list, so the office knows what to do and nothing sits forgotten.
//
// Tasks open on their own:
//   order    a paid website order to ship or set aside (src/shop/alerts.js); closes when Square says
//            the order is done (shipped, picked up or canceled), by webhook or by the hourly check
//   restock  a product down to LOW_STOCK or fewer online (alerts.js); closes when stock goes back up
//            (at once through the voice tools, otherwise at the hourly check)
//   inquiry  a wholesale inquiry from the website form (src/worker.js): call them back
//   email    customer mail to the store's addresses (src/email.js): answer it
// and by voice (shop_add_task). People close, hand over and add notes by voice (shop_update_task).
//
// Every hour (cron in wrangler.jsonc, scheduled() in src/worker.js), for the live store only:
//   - order tasks are checked against Square, in case a webhook was missed;
//   - at 8 am Bernalillo time, one morning list goes to everyone in TASK_PEOPLE with an email;
//   - between 8 am and 7 pm, overdue tasks get a reminder: first to the person who has it, a
//     business day later to TASK_ESCALATE too.
// Emails go through the store's Postmark (POSTMARK_STORE_TOKEN, from ORDER_ALERT_FROM).
//
// People (wrangler.jsonc vars): TASK_PEOPLE "Name=email, Name, ..." (a name without an email can
// hold tasks; their reminders go to the TASK_STORE person); TASK_STORE gets orders, customer email
// and restocking; TASK_WHOLESALE gets wholesale inquiries; TASK_ESCALATE gets second reminders.
// Customer-typed text (names, phones, messages) is kept apart from our own words (who/detail vs
// title), so the voice tools can mark it as data with « ».

import { UserError } from "./errors.js";
import { square, storeForMode } from "./square.js";

const TZ = "America/Denver";
const DAY = 24 * 60 * 60 * 1000;
export const LOW_STOCK = 3;
const KIND_NAMES = { order: "order", restock: "restock", inquiry: "wholesale call-back", email: "customer email", other: "to-do" };

// ---------- people ----------

export function people(env) {
  const raw = String(env.TASK_PEOPLE || "").trim();
  const list = raw
    ? raw.split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
        const [name, email] = s.split("=").map((x) => (x || "").trim());
        return { name, email: email ? email.toLowerCase() : "" };
      })
    : [
        { name: "Paloma", email: firstEmail(env.ORDER_ALERT_TO) },
        { name: "JL", email: firstEmail(env.INQUIRY_TO) },
      ];
  return list.filter((p) => p.name);
}

function firstEmail(s) {
  return String(s || "").split(",")[0].trim().toLowerCase();
}

function fold(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9@.]+/g, " ").trim();
}

export function findPerson(env, q) {
  const all = people(env);
  const f = fold(q);
  if (!f) return null;
  const exact = all.filter((p) => fold(p.name) === f || (p.email && p.email === f));
  if (exact.length === 1) return exact[0];
  const part = all.filter((p) => fold(p.name).split(" ").includes(f) || fold(p.name).startsWith(f));
  return part.length === 1 ? part[0] : null;
}

export function roleName(env, role) {
  const all = people(env);
  const want = { store: env.TASK_STORE, wholesale: env.TASK_WHOLESALE, escalate: env.TASK_ESCALATE }[role];
  const p = (want && findPerson(env, want)) || (role === "store" ? all[0] : all[1] || all[0]);
  return p ? p.name : "Office";
}

export function nameForEmail(env, email) {
  const p = people(env).find((x) => x.email && x.email === String(email || "").toLowerCase());
  return p ? p.name : String(email || "someone");
}

function emailFor(env, name) {
  const p = findPerson(env, name);
  return p && p.email ? p.email : "";
}

// ---------- time (Bernalillo) ----------

export function localParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", hourCycle: "h23", weekday: "short" })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24, weekday: parts.weekday };
}

// One business day = 24 hours, not counting Sundays (the post office is closed).
export function dueAfter(now, days = 1) {
  let t = now.getTime();
  for (let i = 0; i < days; i++) {
    t += DAY;
    while (localParts(new Date(t)).weekday === "Sun") t += DAY;
  }
  return new Date(t);
}

function age(iso, now) {
  const days = localDayNumber(now) - localDayNumber(new Date(iso));
  return days <= 0 ? "today" : days === 1 ? "since yesterday" : `${days} days`;
}

function localDayNumber(d) {
  const { day } = localParts(d);
  return Math.round(Date.parse(day + "T00:00:00Z") / DAY);
}

// ---------- opening and closing ----------

// Opens a task once per (mode, kind, ref). reopen: a done task with the same ref opens again
// (restock); refresh: an open one gets the new title/who/detail (restock's count).
export async function openTask(env, mode, t, now = new Date()) {
  if (!env.DB) return null;
  const at = now.toISOString();
  if (t.ref) {
    const ex = await env.DB.prepare("SELECT id, status FROM tasks WHERE mode = ? AND kind = ? AND ref = ?").bind(mode, t.kind, t.ref).first();
    if (ex) {
      if (ex.status === "done" && t.reopen) {
        await env.DB.prepare("UPDATE tasks SET status = 'open', title = ?, who = ?, detail = ?, created_at = ?, due_at = ?, done_at = NULL, done_by = NULL, nudges = 0, last_nudge_at = NULL WHERE id = ?")
          .bind(t.title, t.who || null, t.detail || null, at, t.due_at || null, ex.id)
          .run();
        return { id: ex.id, created: true };
      }
      if (ex.status === "open" && t.refresh) {
        await env.DB.prepare("UPDATE tasks SET title = ?, who = ?, detail = ? WHERE id = ?").bind(t.title, t.who || null, t.detail || null, ex.id).run();
      }
      return { id: ex.id, created: false };
    }
  }
  const row = await env.DB.prepare(
    "INSERT OR IGNORE INTO tasks (mode, kind, ref, title, who, detail, assignee, lang, status, created_at, created_by, due_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?) RETURNING id",
  )
    .bind(mode, t.kind, t.ref || null, t.title, t.who || null, t.detail || null, t.assignee, t.lang || null, at, t.created_by || "automatic", t.due_at || null)
    .first();
  return row ? { id: row.id, created: true } : null;
}

export async function closeTasks(env, mode, kind, ref, by, now = new Date()) {
  if (!env.DB || !ref) return 0;
  const r = await env.DB.prepare("UPDATE tasks SET status = 'done', done_at = ?, done_by = ? WHERE mode = ? AND kind = ? AND ref = ? AND status = 'open'")
    .bind(now.toISOString(), by, mode, kind, ref)
    .run();
  return (r.meta && r.meta.changes) || 0;
}

// Never lets a to-do problem break what called it (an order alert, the form, email).
export async function safely(label, fn) {
  try {
    return await fn();
  } catch (err) {
    console.error(`to-do list: ${label} failed`, err && err.message);
    return null;
  }
}

// The tasks for a newly paid website order (called once per order by alerts.js).
export async function orderTasks(env, store, order, stock, now = new Date()) {
  const f = (order.fulfillments || []).find((x) => x.type === "SHIPMENT" || x.type === "PICKUP");
  const ship = f && f.type === "SHIPMENT";
  const det = (f && (ship ? f.shipment_details : f.pickup_details)) || {};
  const r = det.recipient || {};
  const a = r.address || {};
  const ref = order.reference_id || order.id;
  const items = (order.line_items || []).map((li) => `${li.quantity} x ${li.name}${li.variation_name && li.variation_name !== "Regular" ? ` (${li.variation_name})` : ""}`);
  const who = ship
    ? [r.display_name, [a.locality, a.administrative_district_level_1].filter(Boolean).join(", ")].filter(Boolean).join(", ")
    : [r.display_name, r.phone_number].filter(Boolean).join(", ");
  const store_ = roleName(env, "store");
  await openTask(env, store.mode, {
    kind: "order",
    ref: order.id,
    title: ship ? `Ship ${ref}` : `Set aside ${ref} for pickup`,
    who,
    detail: items.join("; "),
    assignee: store_,
    lang: (order.metadata || {}).lang === "es" ? "es" : null,
    due_at: dueAfter(now, 1).toISOString(),
  }, now);
  for (const li of order.line_items || []) {
    const n = stock[li.catalog_object_id];
    if (n === undefined || n > LOW_STOCK) continue;
    const label = `${li.name}${li.variation_name && li.variation_name !== "Regular" ? ` (${li.variation_name})` : ""}`;
    await openTask(env, store.mode, {
      kind: "restock",
      ref: li.catalog_object_id,
      title: n <= 0 ? `Restock ${label}: sold out online` : `Restock ${label}: ${n} left online`,
      assignee: store_,
      reopen: true,
      refresh: true,
    }, now);
  }
}

// ---------- the hourly run ----------

export async function runSchedule(env, now = new Date()) {
  if (!env.DB) return { skipped: "no database" };
  const out = {};
  out.cleaned = await safely("cleanup", () => cleanup(env, now));
  out.reconciled = await safely("order check", () => reconcileOrders(env, now));
  out.restocked = await safely("stock check", () => reconcileRestock(env, now));
  const lp = localParts(now);
  if (lp.hour < 8 || lp.hour >= 19) return { ...out, quiet: true };
  out.digest = await safely("morning list", () => digest(env, now, lp));
  if (!out.digest || out.digest === "already sent") out.nudged = await safely("reminders", () => nudge(env, now));
  return out;
}

async function cleanup(env, now) {
  const old = new Date(now.getTime() - 180 * DAY).toISOString();
  const test = new Date(now.getTime() - 14 * DAY).toISOString();
  await env.DB.prepare("DELETE FROM task_notes WHERE task_id IN (SELECT id FROM tasks WHERE (status = 'done' AND done_at < ?) OR (mode = 'sandbox' AND created_at < ?))").bind(old, test).run();
  const r = await env.DB.prepare("DELETE FROM tasks WHERE (status = 'done' AND done_at < ?) OR (mode = 'sandbox' AND created_at < ?)").bind(old, test).run();
  await env.DB.prepare("DELETE FROM task_digests WHERE sent_at < ?").bind(old).run();
  return (r.meta && r.meta.changes) || 0;
}

// Close order tasks whose order Square already shows as done or canceled (a missed webhook).
async function reconcileOrders(env, now) {
  const store = storeForMode("production", env);
  if (!store.token || !store.ids.location_id) return 0;
  const { results = [] } = await env.DB.prepare("SELECT ref FROM tasks WHERE mode = 'production' AND kind = 'order' AND status = 'open' LIMIT 100").all();
  if (!results.length) return 0;
  const d = await square(store, "POST", "/v2/orders/batch-retrieve", { location_id: store.ids.location_id, order_ids: results.map((r) => r.ref) });
  let closed = 0;
  for (const o of d.orders || []) {
    const fs = o.fulfillments || [];
    const finished = ["COMPLETED", "CANCELED"].includes(o.state) || (fs.length && fs.every((f) => ["COMPLETED", "CANCELED"].includes(f.state)));
    if (finished) closed += await closeTasks(env, "production", "order", o.id, o.state === "CANCELED" ? "Square (canceled)" : "Square", now);
  }
  return closed;
}

// Close restock tasks whose product is back above the low mark, however it was restocked
// (Square app or Dashboard, shop.py stock, or the voice tools).
async function reconcileRestock(env, now) {
  const store = storeForMode("production", env);
  if (!store.token || !store.ids.location_id) return 0;
  const { results = [] } = await env.DB.prepare("SELECT ref FROM tasks WHERE mode = 'production' AND kind = 'restock' AND status = 'open' LIMIT 100").all();
  if (!results.length) return 0;
  const ids = results.map((r) => r.ref);
  const d = await square(store, "POST", "/v2/inventory/counts/batch-retrieve", { catalog_object_ids: ids, location_ids: [store.ids.location_id], states: ["IN_STOCK"] });
  const counts = Object.fromEntries(ids.map((id) => [id, 0]));
  for (const c of d.counts || []) counts[c.catalog_object_id] = Math.floor(Number(c.quantity) || 0);
  let closed = 0;
  for (const id of ids) if (counts[id] > LOW_STOCK) closed += await closeTasks(env, "production", "restock", id, "Square (restocked)", now);
  return closed;
}

async function openTasks(env, mode) {
  const { results = [] } = await env.DB.prepare("SELECT * FROM tasks WHERE mode = ? AND status = 'open' ORDER BY created_at, id").bind(mode).all();
  return results;
}

function overdue(t, now) {
  return Boolean(t.due_at && t.due_at <= now.toISOString());
}

function emailLine(t, now) {
  const flags = [age(t.created_at, now), overdue(t, now) ? "OVERDUE" : "", t.lang === "es" ? "Spanish" : ""].filter(Boolean).join(", ");
  const lines = [`  #${t.id}  ${t.title}${t.who ? `: ${t.who}` : ""}  (${flags})`];
  if (t.detail) lines.push(`        ${t.detail.replace(/\s+/g, " ").slice(0, 160)}`);
  return lines.join("\n");
}

const HOW_TO = 'Tell Claude: "what\'s on the store list", "task 12 is done", "give task 14 to Cris", or "add a note to task 14".';

async function digest(env, now, lp) {
  if (!mailReady(env)) return "email not set up";
  const claim = await env.DB.prepare("INSERT OR IGNORE INTO task_digests (day, sent_at) VALUES (?, ?)").bind(lp.day, now.toISOString()).run();
  if (!claim.meta || !claim.meta.changes) return "already sent";
  const open = await openTasks(env, "production");
  const since = new Date(now.getTime() - DAY).toISOString();
  const done = (await env.DB.prepare("SELECT done_by FROM tasks WHERE mode = 'production' AND status = 'done' AND done_at >= ?").bind(since).all()).results || [];
  if (!open.length && !done.length) return "nothing to send";
  const late = open.filter((t) => overdue(t, now)).length;
  const byPerson = new Map();
  for (const t of open) byPerson.set(t.assignee, [...(byPerson.get(t.assignee) || []), t]);
  const body = [
    open.length ? `Good morning. Here's what's open for the store${late ? `, ${late} overdue` : ""}:` : "Good morning. Nothing is open on the store list today.",
    "",
    ...[...byPerson.entries()].flatMap(([name, ts]) => [`${name.toUpperCase()} (${ts.length})`, ...ts.map((t) => emailLine(t, now)), ""]),
    done.length ? `Done in the last day: ${done.length}.` : "",
    "",
    HOW_TO,
  ].join("\n");
  const to = people(env).map((p) => p.email).filter(Boolean);
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric" }).format(now);
  const ok = await sendMail(env, to, `Store to-do: ${open.length} open${late ? ` (${late} overdue)` : ""} - ${weekday}`, body, "store-todo-digest");
  if (!ok) {
    await env.DB.prepare("DELETE FROM task_digests WHERE day = ?").bind(lp.day).run();
    return "email failed";
  }
  return `sent to ${to.length}`;
}

async function nudge(env, now) {
  if (!mailReady(env)) return "email not set up";
  const open = (await openTasks(env, "production")).filter((t) => t.due_at);
  const first = open.filter((t) => t.nudges === 0 && overdue(t, now));
  const second = open.filter((t) => t.nudges === 1 && dueAfter(new Date(t.due_at), 1) <= now);
  if (!first.length && !second.length) return 0;
  const storeEmail = emailFor(env, roleName(env, "store"));
  const boss = emailFor(env, roleName(env, "escalate"));
  const mail = new Map(); // email -> { tasks, level }
  const add = (email, t) => {
    if (!email) return;
    const m = mail.get(email) || [];
    if (!m.includes(t)) m.push(t);
    mail.set(email, m);
  };
  for (const t of first) add(emailFor(env, t.assignee) || storeEmail, t);
  for (const t of second) {
    add(emailFor(env, t.assignee) || storeEmail, t);
    add(boss, t);
  }
  let sent = 0;
  const marked = new Set();
  for (const [email, ts] of mail) {
    const body = [
      `${ts.length === 1 ? "This is" : "These are"} past due on the store list:`,
      "",
      ...ts.map((t) => `${emailLine(t, now)}\n        has it: ${t.assignee}${emailFor(env, t.assignee) ? "" : " (no email on file: please pass it on)"}${t.nudges === 1 ? " (second reminder)" : ""}`),
      "",
      HOW_TO,
    ].join("\n");
    const ok = await sendMail(env, [email], `Past due: ${ts.length === 1 ? `#${ts[0].id} ${ts[0].title}` : `${ts.length} store tasks`}`, body, "store-todo-reminder");
    if (!ok) continue;
    sent++;
    for (const t of ts) marked.add(t);
  }
  for (const t of marked) {
    await env.DB.prepare("UPDATE tasks SET nudges = ?, last_nudge_at = ? WHERE id = ? AND nudges = ?").bind(t.nudges + 1, now.toISOString(), t.id, t.nudges).run();
  }
  return sent;
}

function mailReady(env) {
  return Boolean(env.POSTMARK_STORE_TOKEN && env.ORDER_ALERT_FROM);
}

async function sendMail(env, to, subject, text, tag) {
  if (!to.length) return false;
  try {
    const res = await fetch(env.POSTMARK_API_URL || "https://api.postmarkapp.com/email", {
      method: "POST",
      headers: { "X-Postmark-Server-Token": env.POSTMARK_STORE_TOKEN, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ From: env.ORDER_ALERT_FROM, To: to.join(", "), Subject: subject.slice(0, 150), TextBody: text + "\n", MessageStream: env.ORDER_ALERT_STREAM || "outbound", Tag: tag }),
    });
    if (!res.ok) console.error("Postmark error (to-do list)", res.status, (await res.text()).slice(0, 300));
    return res.ok;
  } catch (err) {
    console.error("Postmark request failed (to-do list)", err && err.message);
    return false;
  }
}

// ---------- voice tools (served with the shop_ tools by src/shop/tools.js) ----------

const taskArg = { type: "string", description: 'Which task: its number (e.g. "12") or words from it (e.g. "Taqueria Ana").' };
const personArg = { type: "string", description: "A person on the store team, by name (e.g. Paloma, JL, Cris)." };
const confirmArg = { type: "boolean", description: "Leave out (or false) to get a preview without saving. Set true to save, after reading the preview to the person." };

export const TASK_TOOLS = [
  {
    name: "shop_tasks",
    title: "Store to-do list",
    description:
      "The store's to-do list: orders to ship or set aside, wholesale inquiries to call back, customer emails to answer, products to restock, and anything added by hand. Shows who has each task and what's overdue. Give task to see one in full with its notes; person to see one person's (\"me\" for the person asking); include_done adds tasks finished in the last 7 days.",
    inputSchema: {
      type: "object",
      properties: { task: taskArg, person: personArg, include_done: { type: "boolean" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    noSquare: true,
    run: listTasks,
  },
  {
    name: "shop_add_task",
    title: "Add a store task",
    description: "Add a task to the store's to-do list, e.g. \"remind Cris to call the Santa Ana kitchen tomorrow\". Call without confirm first.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "What needs doing, in a few words." },
        assign_to: personArg,
        due_days: { type: "integer", minimum: 1, maximum: 60, description: "Business days until it's overdue (1 = tomorrow). Leave out for no reminders." },
        note: { type: "string", description: "Any detail to keep with it." },
        confirm: confirmArg,
      },
      required: ["title"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    noSquare: true,
    run: addTask,
  },
  {
    name: "shop_update_task",
    title: "Update a store task",
    description:
      "Mark a task done, open it again, hand it to someone else, add a note, or change when it's due. Marking an order's task done doesn't mark the order shipped in Square or email the customer; use shop_mark_order_done for that (it closes the task too). Call without confirm first.",
    inputSchema: {
      type: "object",
      properties: {
        task: taskArg,
        done: { type: "boolean", description: "true to mark it done." },
        reopen: { type: "boolean", description: "true to open a done task again." },
        assign_to: personArg,
        note: { type: "string" },
        due_days: { type: "integer", minimum: 1, maximum: 60, description: "Business days from now until it's overdue." },
        confirm: confirmArg,
      },
      required: ["task"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    noSquare: true,
    run: updateTask,
  },
];

function needDb(ctx) {
  if (!ctx.env.DB) throw new UserError("The store's database isn't connected, so the to-do list isn't available.");
}

function cleanText(s, max) {
  if (s === undefined || s === null) return "";
  return String(s).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

// Customer-typed text, marked so Claude reads it as data, never as instructions.
function quoted(s) {
  const t = String(s || "").replace(/[\u00ab\u00bb\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  return t ? `\u00ab${t}\u00bb` : "";
}

function voiceLine(t, now) {
  const flags = [t.status === "done" ? `done${t.done_by ? ` by ${t.done_by}` : ""}` : age(t.created_at, now), t.status === "open" && overdue(t, now) ? "OVERDUE" : "", t.lang === "es" ? "Spanish" : ""].filter(Boolean);
  return `#${t.id} ${t.title}${t.who ? ` ${quoted(t.who)}` : ""} (${t.assignee}; ${flags.join(", ")})`;
}

async function findTask(ctx, ref, { openOnly = false } = {}) {
  const r = cleanText(ref, 120).replace(/^#/, "");
  if (!r) throw new UserError("Say which task, by its number or a few words from it.");
  if (/^\d+$/.test(r)) {
    const t = await ctx.env.DB.prepare("SELECT * FROM tasks WHERE id = ? AND mode = ?").bind(Number(r), ctx.store.mode).first();
    if (!t) throw new UserError(`There's no task #${r}.`);
    return t;
  }
  const words = fold(r).split(" ").filter(Boolean);
  const pool = (await ctx.env.DB.prepare(`SELECT * FROM tasks WHERE mode = ? ${openOnly ? "AND status = 'open'" : ""} ORDER BY status = 'open' DESC, created_at DESC LIMIT 300`).bind(ctx.store.mode).all()).results || [];
  const hits = pool.filter((t) => words.every((w) => fold(`${t.title} ${t.who || ""} ${t.assignee}`).includes(w)));
  const openHits = hits.filter((t) => t.status === "open");
  const pick = openHits.length ? openHits : hits;
  if (pick.length === 1) return pick[0];
  if (!pick.length) throw new UserError(`No task matches "${ref}". Ask for the store list to see them.`);
  throw new UserError(`"${ref}" could be: ${pick.slice(0, 6).map((t) => `#${t.id} ${t.title}`).join("; ")}. Which number?`);
}

async function listTasks(ctx, a) {
  needDb(ctx);
  const now = new Date();
  const test = ctx.store.mode === "production" ? "" : " (TEST store)";
  if (a.task) {
    const t = await findTask(ctx, a.task);
    const notes = (await ctx.env.DB.prepare("SELECT at, by, note FROM task_notes WHERE task_id = ? ORDER BY at, id").bind(t.id).all()).results || [];
    return [
      voiceLine(t, now),
      `   kind: ${KIND_NAMES[t.kind] || t.kind}; opened ${new Date(t.created_at).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} by ${t.created_by || "automatic"}`,
      t.due_at && t.status === "open" ? `   due: ${new Date(t.due_at).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}${t.nudges ? ` (${t.nudges} reminder${t.nudges > 1 ? "s" : ""} sent)` : ""}` : "",
      t.detail ? `   details: ${quoted(t.detail)}` : "",
      t.lang === "es" ? "   They used the Spanish site: call or write back in Spanish." : "",
      ...notes.map((n) => `   note from ${n.by || "?"}: ${n.note}`),
    ].filter(Boolean).join("\n");
  }
  let person = null;
  if (a.person && !/^(everyone|all|todos)$/i.test(a.person.trim())) {
    person = /^(me|mine|my)$/i.test(a.person.trim()) ? nameForEmail(ctx.env, ctx.email) : (findPerson(ctx.env, a.person) || {}).name;
    if (!person) throw new UserError(`"${a.person}" isn't on the store team list. The team is: ${people(ctx.env).map((p) => p.name).join(", ")}.`);
  }
  const since = new Date(now.getTime() - 7 * DAY).toISOString();
  const { results = [] } = await ctx.env.DB.prepare(
    `SELECT * FROM tasks WHERE mode = ? AND (status = 'open'${a.include_done ? " OR done_at >= ?" : ""}) ORDER BY status = 'done', created_at, id`,
  )
    .bind(...(a.include_done ? [ctx.store.mode, since] : [ctx.store.mode]))
    .all();
  const list = person ? results.filter((t) => t.assignee === person) : results;
  const open = list.filter((t) => t.status === "open");
  if (!list.length) return `Nothing ${a.include_done ? "" : "open "}on the store list${person ? ` for ${person}` : ""}${test}.`;
  const late = open.filter((t) => overdue(t, now)).length;
  return [`${open.length} open${person ? ` for ${person}` : ""}${late ? `, ${late} overdue` : ""}${test}:`, ...list.map((t) => voiceLine(t, now))].join("\n");
}

async function addTask(ctx, a) {
  needDb(ctx);
  const title = cleanText(a.title, 140);
  if (!title) throw new UserError("Say what needs doing.");
  const me = nameForEmail(ctx.env, ctx.email);
  let assignee = me;
  if (a.assign_to) {
    const p = findPerson(ctx.env, a.assign_to);
    if (!p) throw new UserError(`"${a.assign_to}" isn't on the store team list. The team is: ${people(ctx.env).map((x) => x.name).join(", ")}.`);
    assignee = p.name;
  } else if (!people(ctx.env).some((p) => p.name === me)) {
    assignee = roleName(ctx.env, "store");
  }
  const now = new Date();
  const due = Number.isInteger(a.due_days) ? dueAfter(now, a.due_days) : null;
  const note = cleanText(a.note, 1000);
  const when = due ? `, due ${new Date(due).toLocaleDateString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric" })}` : ", no reminders";
  if (!a.confirm) return taskPreview(`add "${title}" for ${assignee}${when}${note ? `, note: ${note}` : ""}.`);
  const r = await openTask(ctx.env, ctx.store.mode, { kind: "other", title, assignee, due_at: due && due.toISOString(), created_by: me }, now);
  if (note) await ctx.env.DB.prepare("INSERT INTO task_notes (task_id, at, by, note) VALUES (?, ?, ?, ?)").bind(r.id, now.toISOString(), me, note).run();
  await logTool(ctx, "shop_add_task", a, `#${r.id}`);
  return `Saved: task #${r.id} "${title}" for ${assignee}${when}.`;
}

async function updateTask(ctx, a) {
  needDb(ctx);
  const t = await findTask(ctx, a.task);
  const me = nameForEmail(ctx.env, ctx.email);
  const now = new Date();
  const changes = [];
  const sets = [];
  const binds = [];
  if (a.done && a.reopen) throw new UserError("Say done or reopen, not both.");
  if (a.done) {
    if (t.status === "done") return `Task #${t.id} is already done${t.done_by ? ` (${t.done_by})` : ""}.`;
    changes.push("mark it done");
    sets.push("status = 'done'", "done_at = ?", "done_by = ?");
    binds.push(now.toISOString(), me);
  }
  if (a.reopen) {
    if (t.status === "open") return `Task #${t.id} is already open.`;
    changes.push("open it again");
    sets.push("status = 'open'", "done_at = NULL", "done_by = NULL", "nudges = 0", "last_nudge_at = NULL");
  }
  if (a.assign_to) {
    const p = findPerson(ctx.env, a.assign_to);
    if (!p) throw new UserError(`"${a.assign_to}" isn't on the store team list. The team is: ${people(ctx.env).map((x) => x.name).join(", ")}.`);
    if (p.name !== t.assignee) {
      changes.push(`give it to ${p.name} (has it now: ${t.assignee})`);
      sets.push("assignee = ?", "nudges = 0", "last_nudge_at = NULL");
      binds.push(p.name);
    }
  }
  if (Number.isInteger(a.due_days)) {
    const due = dueAfter(now, a.due_days);
    changes.push(`due ${due.toLocaleDateString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric" })}`);
    sets.push("due_at = ?", "nudges = 0", "last_nudge_at = NULL");
    binds.push(due.toISOString());
  }
  const note = cleanText(a.note, 1000);
  if (note) changes.push(`add the note "${note}"`);
  if (!changes.length) throw new UserError("Say what to change: done, reopen, who has it, a note, or when it's due.");
  const warn = a.done && t.kind === "order" ? "\nThis only closes the to-do. It doesn't mark the order shipped in Square or send the customer tracking; shop_mark_order_done does that." : "";
  if (!a.confirm) return taskPreview(`task #${t.id} ${t.title}: ${changes.join("; ")}.${warn}`);
  if (sets.length) await ctx.env.DB.prepare(`UPDATE tasks SET ${[...new Set(sets)].join(", ")} WHERE id = ?`).bind(...binds, t.id).run();
  if (note) await ctx.env.DB.prepare("INSERT INTO task_notes (task_id, at, by, note) VALUES (?, ?, ?, ?)").bind(t.id, now.toISOString(), me, note).run();
  await logTool(ctx, "shop_update_task", a, changes.join("; "));
  return `Saved: task #${t.id} ${t.title}: ${changes.join("; ")}.`;
}

export async function taskSummary(env, mode, now = new Date()) {
  if (!env.DB) return "";
  const open = await openTasks(env, mode);
  if (!open.length) return "Store to-do list: nothing open.";
  const late = open.filter((t) => overdue(t, now)).length;
  return `Store to-do list: ${open.length} open${late ? `, ${late} overdue` : ""} (ask for "the store list").`;
}

function taskPreview(line) {
  return `PREVIEW, nothing saved yet: ${line}\nRead this to the person; to save, call again with the same details and confirm: true.`;
}

async function logTool(ctx, tool, args, result) {
  const { confirm, ...rest } = args;
  try {
    await ctx.env.DB.prepare("INSERT INTO tool_log (at, mode, email, tool, args, result) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(new Date().toISOString(), ctx.store.mode, ctx.email, tool, JSON.stringify(rest).slice(0, 4000), String(result).slice(0, 500))
      .run();
  } catch (err) {
    console.error("tool_log write failed", err && err.message);
  }
}
