// Shared test harness: runs the bundled Worker (tests/.build/worker.mjs, made by tests/run.mjs) in
// Node with stand-ins for D1 (node:sqlite with every migration applied), Postmark (a local HTTP
// server that records mails), caches.default and the rate limits.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(HERE, "..");
export const SITE = path.join(ROOT, "fresh_for_less_website_v11_complete");
export const worker = (await import(path.join(HERE, ".build", "worker.mjs"))).default;

globalThis.caches = { default: { async match() {}, async put() {} } };

export function makeDb() {
  const db = new DatabaseSync(":memory:");
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(fs.readFileSync(path.join(ROOT, "migrations", f), "utf8"));
  }
  const DB = {
    prepare(sql) {
      const st = db.prepare(sql);
      let args = [];
      const o = {
        bind(...a) { args = a.map((x) => (x === undefined ? null : x)); return o; },
        async run() { const r = st.run(...args); return { meta: { changes: Number(r.changes) } }; },
        async first() { return st.get(...args) || null; },
        async all() { return { results: st.all(...args) }; },
      };
      return o;
    },
    async batch(stmts) { return Promise.all(stmts.map((s) => s.run())); },
  };
  return { db, DB };
}

// A Postmark stand-in. mails holds each sent message; set failNext to answer the next send with 500.
export async function postmark() {
  const pm = { mails: [], failNext: false };
  pm.server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      if (pm.failNext) { pm.failNext = false; res.writeHead(500); return res.end("boom"); }
      pm.mails.push({ token: req.headers["x-postmark-server-token"], ...JSON.parse(b) });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((r) => pm.server.listen(0, "127.0.0.1", r));
  pm.url = `http://127.0.0.1:${pm.server.address().port}/email`;
  pm.close = () => pm.server.close();
  return pm;
}

// Serves the site's files like the ASSETS binding (directory index, 404.html for unknown paths).
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".xml": "application/xml", ".jpg": "image/jpeg", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml" };
export const ASSETS = {
  async fetch(req) {
    const url = new URL(req.url);
    let p = path.join(SITE, decodeURIComponent(url.pathname));
    if (!p.startsWith(SITE)) return new Response("no", { status: 403 });
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
      if (!url.pathname.endsWith("/")) return new Response(null, { status: 307, headers: { Location: url.pathname + "/" } });
      p = path.join(p, "index.html");
    }
    if (!fs.existsSync(p)) return new Response(fs.readFileSync(path.join(SITE, "404.html")), { status: 404, headers: { "Content-Type": TYPES[".html"] } });
    return new Response(fs.readFileSync(p), { headers: { "Content-Type": TYPES[path.extname(p)] || "application/octet-stream" } });
  },
};

export const allow = { async limit() { return { success: true }; } };
export const BASE = "https://test.example.workers.dev"; // not freshforlessnm.com, so the Worker uses the Square Sandbox

export function caller(env, base = BASE) {
  return (p, init = {}) => worker.fetch(new Request(base + p, init), env, { waitUntil() {} });
}

let passed = 0, failed = 0;
export function ok(label, cond, extra = "") {
  cond ? passed++ : failed++;
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${!cond && extra !== "" ? `  (${String(extra).slice(0, 300)})` : ""}`);
}
export function done(...closers) {
  for (const c of closers) c && c();
  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

// Square Sandbox, through the network proxy that adds the token (never put a real token here).
export const SANDBOX = "https://connect.squareupsandbox.com/v2";
export const SQ = { Authorization: "Bearer proxy-injected", "Square-Version": "2025-01-23", "Content-Type": "application/json" };
export async function square(p, init = {}) {
  const r = await fetch(SANDBOX + p, { ...init, headers: { ...SQ, ...(init.headers || {}) } });
  return r.json();
}
