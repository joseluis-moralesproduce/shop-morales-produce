// Cloudflare Worker for freshforlessnm.com (the Fresh For Less store).
// Static pages are served from the assets directory; only /api/* runs this code
// (see "run_worker_first" in wrangler.jsonc).
//
// POST /api/wholesale-inquiry
//   Validates the wholesale inquiry form and emails it to the owners.
//   Email goes through Postmark (https://postmarkapp.com) when these Worker settings exist:
//     POSTMARK_SERVER_TOKEN  (secret)   the Postmark server's API token
//     INQUIRY_TO             (variable) where inquiries are sent, comma-separated
//     INQUIRY_FROM           (variable) sender; its address must be a confirmed Postmark
//                                       sender signature or on a verified domain
//   Without them the form answers "not available, please call" instead of dropping the inquiry.
//
// /api/shop/*  the online store: products, photos and Square checkout (see src/shop/api.js).
// /shop/*, /es/shop/*  static pages as usual; /shop/<link name>/ (and its Spanish twin under /es/)
//              for a Website Shop product is made from Square (src/shop/pages.js), and /sitemap.xml
//              gets those product pages added.

import { handleEmail } from "./email.js";
import { handleShop } from "./shop/api.js";
import { handleWellKnown } from "./shop/oauth.js";
import { handleShopPath, handleSitemap } from "./shop/pages.js";
import { openTask, runSchedule, roleName, dueAfter, safely } from "./shop/tasks.js";
import { storeFor } from "./shop/square.js";

const FIELDS = {
  business: { label: "Business name", ask: "business name", askEs: "el nombre del negocio", max: 120, required: true },
  name: { label: "Contact name", ask: "name", askEs: "su nombre", max: 120, required: true },
  phone: { label: "Phone", ask: "phone number", askEs: "su teléfono", max: 40, required: true },
  email: { label: "Email", ask: "email", askEs: "su correo electrónico", max: 160, required: false },
  type: { label: "Business type", ask: "business type", askEs: "el tipo de negocio", max: 60, required: false },
  city: { label: "City / area", ask: "city", askEs: "la ciudad", max: 80, required: false },
  details: { label: "What they need", ask: "message", askEs: "su mensaje", max: 2000, required: true },
};

const BUSINESS_TYPES = ["Restaurant", "Market / grocery", "Paletería / café", "Food truck", "Non-profit / community program", "Other"];

const MIN_FILL_MS = 3000; // humans take longer than this to fill the form

export default {
  // Store email (hello@freshforlessnm.com etc.), routed here by Cloudflare Email Routing.
  async email(message, env) {
    return handleEmail(message, env);
  },
  // Every hour (wrangler.jsonc triggers): the store's to-do list checks, morning list and reminders (src/shop/tasks.js).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runSchedule(env, new Date(event.scheduledTime || Date.now())).then((r) => console.log("to-do run", JSON.stringify(r))));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/shop/")) return handleShop(request, env, ctx);
    // OAuth discovery for the store's voice tools (src/shop/oauth.js).
    if (url.pathname.startsWith("/.well-known/oauth-")) return handleWellKnown(request);
    if (url.pathname.startsWith("/shop/") || url.pathname.startsWith("/es/shop/")) return handleShopPath(request, env, ctx);
    if (url.pathname === "/sitemap.xml") return handleSitemap(request, env, ctx);
    if (url.pathname === "/api/wholesale-inquiry") {
      if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
      return handleInquiry(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};

function refererPath(request) {
  try {
    return new URL(request.headers.get("Referer") || "").pathname;
  } catch {
    return "";
  }
}

async function handleInquiry(request, env) {
  const wantsJson = (request.headers.get("Accept") || "").includes("application/json");
  // The Spanish page (/es/wholesale/) sends lang=es; until the form is read, go by the page it came from.
  let es = /^\/es\//.test(refererPath(request));
  const say = (en, sp) => (es ? sp : en);
  const reply = (status, body) =>
    wantsJson
      ? Response.json(body, { status })
      : Response.redirect(new URL(`${es ? "/es" : ""}/wholesale/?inquiry=${body.ok ? "sent" : "error"}#inquiry`, request.url).toString(), 303);

  let form;
  try {
    form = await request.formData();
  } catch {
    return reply(400, { ok: false, error: say("Please fill out the form and try again.", "Por favor llene el formulario e intente de nuevo.") });
  }
  if (form.get("lang") === "es") es = true;

  // A few sends a minute per address is plenty for people; bots get the same "sent" answer and nothing goes out.
  if (env.FORM_LIMIT) {
    const { success } = await env.FORM_LIMIT.limit({ key: `inquiry:${request.headers.get("CF-Connecting-IP") || "unknown"}` });
    if (!success) return reply(429, { ok: false, error: say("That's a lot of messages at once. Please wait a minute, or call us at (505) 717-5380.", "Son muchos mensajes a la vez. Espere un minuto o llámenos al (505) 717-5380.") });
  }

  // Spam traps: a hidden field people never fill, and a form that was submitted too fast.
  const startedAt = Number(form.get("started_at"));
  if ((form.get("website") || "").toString().trim() !== "" || !startedAt || Date.now() - startedAt < MIN_FILL_MS) {
    return reply(200, { ok: true }); // look successful to bots, send nothing
  }

  const data = {};
  for (const [key, spec] of Object.entries(FIELDS)) {
    const value = (form.get(key) || "").toString().replace(/\r\n?/g, "\n").trim();
    if (spec.required && !value) return reply(400, { ok: false, error: say(`Please add your ${spec.ask}.`, `Por favor agregue ${spec.askEs}.`) });
    if (value.length > spec.max) return reply(400, { ok: false, error: say(`Your ${spec.ask} is too long.`, `El campo de ${spec.askEs.replace(/^(el|la|su) /, "")} es demasiado largo.`) });
    data[key] = value;
  }
  if (data.phone.replace(/\D/g, "").length < 7) return reply(400, { ok: false, error: say("Please check your phone number.", "Por favor revise su número de teléfono.") });
  if (data.email && !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(data.email)) return reply(400, { ok: false, error: say("Please check your email address.", "Por favor revise su correo electrónico.") });
  if (data.type && !BUSINESS_TYPES.includes(data.type)) data.type = "Other";
  data.lang = es ? "es" : "en";

  // On the store's to-do list: someone calls them back (src/shop/tasks.js). Test hosts get test tasks.
  await safely("inquiry task", () =>
    openTask(env, storeFor(request, env).mode, {
      kind: "inquiry",
      ref: crypto.randomUUID(),
      title: "Call back a wholesale inquiry",
      who: [data.business, data.name, data.phone, data.city].filter(Boolean).join(", "),
      detail: [data.type && `Type: ${data.type}`, data.email && `Email: ${data.email}`, data.details].filter(Boolean).join(" | "),
      assignee: roleName(env, "wholesale"),
      lang: es ? "es" : null,
      due_at: dueAfter(new Date(), 1).toISOString(),
    }),
  );

  if (!env.POSTMARK_SERVER_TOKEN || !env.INQUIRY_TO || !env.INQUIRY_FROM) {
    return reply(503, { ok: false, error: say("Online inquiries aren't available right now. Please call (505) 717-5380.", "Las solicitudes en línea no están disponibles ahorita. Llame al (505) 717-5380.") });
  }

  const sent = await sendEmail(env, data);
  if (!sent) return reply(502, { ok: false, error: say("We couldn't send your inquiry. Please call (505) 717-5380.", "No pudimos enviar su solicitud. Llame al (505) 717-5380.") });
  return reply(200, { ok: true });
}

async function sendEmail(env, data) {
  const lines = Object.entries(FIELDS).map(([key, spec]) => `${spec.label}: ${data[key] || "-"}`);
  if (data.lang === "es") lines.push("Language: Spanish (sent from the Spanish page; call back in Spanish)");
  const text = `New wholesale inquiry from freshforlessnm.com\n\n${lines.join("\n")}\n`;
  const html = `<h2>New wholesale inquiry</h2><table cellpadding="6">${Object.entries(FIELDS)
    .map(([key, spec]) => `<tr><td valign="top"><b>${spec.label}</b></td><td>${escapeHtml(data[key] || "-").replace(/\n/g, "<br>")}</td></tr>`)
    .join("")}</table><p style="color:#777">Sent from the wholesale form on freshforlessnm.com</p>`;

  const message = {
    From: env.INQUIRY_FROM,
    To: env.INQUIRY_TO.split(",").map((s) => s.trim()).filter(Boolean).join(", "),
    Subject: `Wholesale inquiry: ${data.business.replace(/\s+/g, " ")}`.slice(0, 150),
    TextBody: text,
    HtmlBody: html,
    MessageStream: "outbound",
    Tag: "wholesale-inquiry",
  };
  if (data.email) message.ReplyTo = data.email; // replying from the inbox reaches the customer

  try {
    // POSTMARK_API_URL is only for local testing against a stand-in server.
    const res = await fetch(env.POSTMARK_API_URL || "https://api.postmarkapp.com/email", {
      method: "POST",
      headers: { "X-Postmark-Server-Token": env.POSTMARK_SERVER_TOKEN, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(message),
    });
    if (!res.ok) console.error("Postmark error", res.status, await res.text());
    return res.ok;
  } catch (err) {
    console.error("Postmark request failed", err);
    return false;
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
