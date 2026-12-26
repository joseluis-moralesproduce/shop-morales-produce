// Wholesale inquiry form (POST /api/wholesale-inquiry): spam traps, checks, Spanish replies, the email.
import { postmark, caller, ok, done, ASSETS } from "./lib.mjs";

const pm = await postmark();
let limited = false;
const env = {
  ASSETS,
  POSTMARK_SERVER_TOKEN: "pm-test",
  INQUIRY_TO: "jl@example.com, office@example.com",
  INQUIRY_FROM: "Fresh For Less <web@example.com>",
  POSTMARK_API_URL: pm.url,
  FORM_LIMIT: { async limit() { return { success: !limited }; } },
};
const call = caller(env);
const good = { business: "Taquería Ana", name: "Ana", phone: "505 555 0101", email: "ana@example.com", type: "Restaurant", city: "Bernalillo", details: "Green chile, 2 sacks a week" };
const send = (fields, { json = true, referer } = {}) =>
  call("/api/wholesale-inquiry", {
    method: "POST",
    body: new URLSearchParams({ started_at: String(Date.now() - 10000), website: "", ...fields }),
    headers: { ...(json ? { Accept: "application/json" } : {}), ...(referer ? { Referer: referer } : {}) },
  });

let r = await send({ ...good, website: "http://spam" });
ok("filled spam field: looks sent, nothing goes out", r.status === 200 && (await r.json()).ok && pm.mails.length === 0);
r = await send({ ...good, started_at: String(Date.now()) });
ok("submitted too fast: looks sent, nothing goes out", r.status === 200 && pm.mails.length === 0);

r = await send({ ...good, phone: "" });
ok("missing phone (English)", r.status === 400 && (await r.json()).error === "Please add your phone number.");
r = await send({ ...good, phone: "", lang: "es" });
ok("missing phone (Spanish)", r.status === 400 && (await r.json()).error === "Por favor agregue su teléfono.");
r = await send({ ...good, phone: "12" });
ok("short phone refused", r.status === 400 && /phone number/.test((await r.json()).error));
r = await send({ ...good, email: "not-an-email" });
ok("bad email refused", r.status === 400 && /email/.test((await r.json()).error));
r = await send({ ...good, details: "x".repeat(2001) });
ok("too long refused", r.status === 400 && /too long/.test((await r.json()).error));
r = await send({ ...good, details: "x".repeat(2001), lang: "es" });
ok("too long refused in Spanish", /demasiado largo/.test((await r.json()).error));

r = await send({ ...good, phone: "" }, { json: false });
ok("no-JavaScript error goes back to /wholesale/", r.status === 303 && new URL(r.headers.get("Location")).pathname === "/wholesale/");
r = await send({ ...good, phone: "" }, { json: false, referer: "https://test.example.workers.dev/es/wholesale/" });
ok("from the Spanish page: back to /es/wholesale/", r.status === 303 && new URL(r.headers.get("Location")).pathname === "/es/wholesale/");

r = await send(good);
const m = pm.mails[0] || {};
ok("good inquiry sent", r.status === 200 && (await r.json()).ok && pm.mails.length === 1);
ok("email to every INQUIRY_TO address, reply-to the customer", m.To === "jl@example.com, office@example.com" && m.ReplyTo === "ana@example.com" && m.token === "pm-test");
ok("email lists the fields", /Business name: Taquería Ana/.test(m.TextBody) && /What they need: Green chile/.test(m.TextBody) && !/Spanish/.test(m.TextBody));

r = await send({ ...good, type: "Hacker", lang: "es" });
const m2 = pm.mails[1] || {};
ok("unknown business type becomes Other", /Business type: Other/.test(m2.TextBody || ""));
ok("Spanish inquiry says to call back in Spanish", /call back in Spanish/.test(m2.TextBody || ""));
ok("customer text is escaped in the HTML email", !/<script/.test((await (async () => { await send({ ...good, details: "<script>x</script>" }); return pm.mails[2].HtmlBody; })())));

limited = true;
r = await send({ ...good, lang: "es" });
ok("rate limit answers 429 in Spanish", r.status === 429 && /Espere un minuto/.test((await r.json()).error));
limited = false;

pm.failNext = true;
r = await send(good);
ok("Postmark failure says to call", r.status === 502 && /call/.test((await r.json()).error));

delete env.POSTMARK_SERVER_TOKEN;
r = await send(good);
ok("without the Postmark secret: tells visitors to call", r.status === 503);

done(pm.close);
