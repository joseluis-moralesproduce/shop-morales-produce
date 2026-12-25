// Sign-in for the store's voice tools (the "Fresh For Less Shop" connector in Claude, src/shop/mcp.js).
//
// A small OAuth 2.1 authorization server, as Claude's custom connectors expect:
//   GET  /.well-known/oauth-protected-resource[/api/shop/mcp]   which server signs people in
//   GET  /.well-known/oauth-authorization-server                 the endpoints below
//   POST /api/shop/oauth/register    Claude registers itself (dynamic client registration)
//   GET  /api/shop/oauth/authorize   sign-in page: email -> 6-digit code -> back to Claude
//   POST /api/shop/oauth/token       code (with PKCE) -> access token (1 h) + refresh token (90 days)
//
// Only the addresses in SHOP_TOOLS_USERS (wrangler.jsonc vars) can sign in. The code is emailed
// through the store's own Postmark server (POSTMARK_STORE_TOKEN, from ORDER_ALERT_FROM), never the
// wholesale one. Removing an address from SHOP_TOOLS_USERS cuts off its tokens at once.
// Everything is stored in D1 (DB, migrations/0002_shop_tools.sql), codes and tokens only as hashes.
// Tokens are tied to the Square account of the host they were issued on (live or Sandbox).

import { storeFor } from "./square.js";

export const MCP_PATH = "/api/shop/mcp";
const SCOPE = "shop";
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 90 * 24 * 60 * 60;
const AUTH_CODE_TTL = 10 * 60;
const PENDING_TTL = 15 * 60;
const LOGIN_CODE_TTL = 10 * 60;
const MAX_SENDS = 3;
const MAX_ATTEMPTS = 5;
const MAX_SENDS_PER_HOUR = 5; // code emails to one address per hour, across sign-ins
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version",
};

export function allowedUsers(env) {
  return String(env.SHOP_TOOLS_USERS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// ---------- metadata ----------

export function handleWellKnown(request) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  const o = url.origin;
  if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
    return json(200, {
      resource: o + MCP_PATH,
      authorization_servers: [o],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "Fresh For Less Shop",
    });
  }
  return json(200, {
    issuer: o,
    authorization_endpoint: `${o}/api/shop/oauth/authorize`,
    token_endpoint: `${o}/api/shop/oauth/token`,
    registration_endpoint: `${o}/api/shop/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
  });
}

// ---------- endpoints ----------

export async function handleOAuth(request, env, ctx, path) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!env.DB) return text(503, "Sign-in isn't set up yet (no database).");
  if (path === "/api/shop/oauth/register") {
    if (request.method !== "POST") return text(405, "Method Not Allowed");
    return register(request, env);
  }
  if (path === "/api/shop/oauth/authorize") {
    if (!(await underLimit(request, env, "oauth-authorize"))) {
      return page(429, "Too many tries", `<p>Too many sign-in tries from here. Wait a minute, then connect again from Claude.</p>`);
    }
    if (request.method === "GET") return authorizeStart(request, env);
    if (request.method === "POST") return authorizeStep(request, env);
    return text(405, "Method Not Allowed");
  }
  if (path === "/api/shop/oauth/token") {
    if (request.method !== "POST") return text(405, "Method Not Allowed");
    return token(request, env, ctx);
  }
  return text(404, "Not found");
}

// Claude's connector callbacks (claude.ai / claude.com) and local apps (Claude Code, Claude Desktop).
function allowedRedirect(uri) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return ["claude.ai", "claude.com"].includes(u.hostname);
  if (u.protocol === "http:") return ["localhost", "127.0.0.1"].includes(u.hostname);
  return false;
}

// Per-IP limit (CHECKOUT_LIMIT: 10 a minute per key). Without the binding (local tests) it lets all through.
async function underLimit(request, env, what) {
  if (!env.CHECKOUT_LIMIT) return true;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const { success } = await env.CHECKOUT_LIMIT.limit({ key: `${what}:${ip}` });
  return success;
}

async function register(request, env) {
  if (!(await underLimit(request, env, "oauth-register"))) return oauthError(429, "invalid_request", "Too many registrations. Try again in a minute.");
  let body;
  try {
    body = await request.json();
  } catch {
    return oauthError(400, "invalid_client_metadata", "Send the client metadata as JSON.");
  }
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u) => typeof u === "string") : [];
  if (!uris.length || uris.length > 10 || !uris.every(allowedRedirect)) {
    return oauthError(400, "invalid_redirect_uri", "Only Claude's connector callback (claude.ai or claude.com) or a local app can use these tools.");
  }
  const name = typeof body.client_name === "string" ? body.client_name.slice(0, 100) : "Claude";
  const clientId = `ffl_${randomToken(18)}`;
  const now = new Date();
  await env.DB.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)")
    .bind(clientId, name, JSON.stringify(uris), now.toISOString())
    .run();
  return json(201, {
    client_id: clientId,
    client_id_issued_at: Math.floor(now.getTime() / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
}

async function getClient(env, clientId) {
  if (!clientId) return null;
  const row = await env.DB.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").bind(clientId).first();
  if (!row) return null;
  return { ...row, redirect_uris: JSON.parse(row.redirect_uris || "[]") };
}

async function authorizeStart(request, env) {
  const url = new URL(request.url);
  const p = url.searchParams;
  const client = await getClient(env, p.get("client_id"));
  if (!client) return page(400, "Can't sign in", `<p>This copy of the connector isn't registered with the store anymore. In Claude, remove the Fresh For Less Shop connector and add it again.</p>`);
  const redirectUri = p.get("redirect_uri") || "";
  if (!client.redirect_uris.includes(redirectUri)) return page(400, "Can't sign in", `<p>The sign-in request didn't come from the app that registered. Try connecting again from Claude.</p>`);
  const state = p.get("state");
  if (p.get("response_type") !== "code") return redirectWithError(redirectUri, state, "unsupported_response_type");
  const challenge = p.get("code_challenge") || "";
  if (p.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
    return redirectWithError(redirectUri, state, "invalid_request", "PKCE with S256 is required.");
  }
  const store = storeFor(request, env);
  const id = randomToken(18);
  await cleanup(env);
  await env.DB.prepare(
    "INSERT INTO oauth_pending (id, mode, client_id, redirect_uri, state, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, store.mode, client.client_id, redirectUri, state, challenge, inSeconds(PENDING_TTL))
    .run();
  return emailPage(id, client.client_name, store.mode);
}

async function authorizeStep(request, env) {
  const form = await request.formData();
  const id = String(form.get("pending") || "");
  const pending = id ? await env.DB.prepare("SELECT * FROM oauth_pending WHERE id = ? AND expires_at > ?").bind(id, nowIso()).first() : null;
  if (!pending) return page(400, "Sign-in expired", `<p>This sign-in took too long or was already used. Go back to Claude and connect again.</p>`);
  const client = await getClient(env, pending.client_id);
  const appName = client ? client.client_name : "Claude";
  const step = String(form.get("step") || "");

  if (step === "email") {
    const email = String(form.get("email") || "").trim().toLowerCase().slice(0, 200);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return emailPage(id, appName, pending.mode, "Enter your email address.");
    if (!env.POSTMARK_STORE_TOKEN || !env.ORDER_ALERT_FROM) {
      console.error("shop tools sign-in: store email (POSTMARK_STORE_TOKEN / ORDER_ALERT_FROM) not set up");
      return page(503, "Sign-in isn't set up yet", `<p>The store can't email sign-in codes until its email is set up. Ask JL to finish the Postmark setup, then try again.</p>`);
    }
    // Count the send first, in one statement, so sends at the same moment can't all get through.
    const counted = await env.DB.prepare("UPDATE oauth_pending SET sends = sends + 1 WHERE id = ? AND sends < ? RETURNING sends").bind(id, MAX_SENDS).first();
    if (!counted) return page(429, "Too many codes", `<p>That's enough codes for one sign-in. Go back to Claude and connect again.</p>`);
    let codeHash = null;
    if (allowedUsers(env).includes(email)) {
      const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
      const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_sends WHERE email = ? AND at > ?").bind(email, hourAgo).first();
      if (recent && recent.n >= MAX_SENDS_PER_HOUR) {
        return page(429, "Too many codes", `<p>That address got several codes in the last hour. Wait a while, then connect again from Claude.</p>`);
      }
      await env.DB.prepare("INSERT INTO oauth_sends (email, at) VALUES (?, ?)").bind(email, nowIso()).run();
      const code = String(randomInt(1000000)).padStart(6, "0");
      const sent = await sendCode(env, email, code, appName, pending.mode);
      if (!sent) return emailPage(id, appName, pending.mode, "The code email didn't go out. Try again in a minute.");
      codeHash = await sha256(`${id}:${code}`);
    }
    // Not on the list: nothing is sent and no code will match, but the page reads the same.
    // A new code doesn't reset the tries: one sign-in gets MAX_ATTEMPTS guesses in all.
    await env.DB.prepare("UPDATE oauth_pending SET email = ?, code_hash = ?, code_expires = ? WHERE id = ?")
      .bind(email, codeHash, inSeconds(LOGIN_CODE_TTL), id)
      .run();
    return codePage(id, email);
  }

  if (step === "code") {
    const code = String(form.get("code") || "").replace(/\D/g, "");
    // Use up one try before checking, in one statement, so guesses sent at the same moment are all counted.
    const row = await env.DB.prepare("UPDATE oauth_pending SET attempts = attempts + 1 WHERE id = ? AND attempts < ? RETURNING attempts, code_hash, code_expires, email")
      .bind(id, MAX_ATTEMPTS)
      .first();
    if (!row) {
      await env.DB.prepare("DELETE FROM oauth_pending WHERE id = ?").bind(id).run();
      return page(429, "Too many tries", `<p>Go back to Claude and connect again to get a new code.</p>`);
    }
    const good = row.code_hash && row.code_expires > nowIso() && code.length === 6 && (await sha256(`${id}:${code}`)) === row.code_hash;
    if (!good) {
      const left = MAX_ATTEMPTS - row.attempts;
      if (left <= 0) {
        await env.DB.prepare("DELETE FROM oauth_pending WHERE id = ?").bind(id).run();
        return page(429, "Too many tries", `<p>Go back to Claude and connect again to get a new code.</p>`);
      }
      const why = row.code_expires && row.code_expires <= nowIso() ? "That code expired. Send a new one." : `That code didn't match. ${left} ${left === 1 ? "try" : "tries"} left.`;
      return codePage(id, row.email, why);
    }
    // Only the request that deletes the sign-in gets the code.
    const claimed = await env.DB.prepare("DELETE FROM oauth_pending WHERE id = ? RETURNING id").bind(id).first();
    if (!claimed) return page(400, "Sign-in expired", `<p>This sign-in was already used. Go back to Claude and connect again.</p>`);
    const authCode = randomToken(32);
    await env.DB.prepare(
      "INSERT INTO oauth_codes (code_hash, mode, client_id, redirect_uri, code_challenge, email, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(await sha256(authCode), pending.mode, pending.client_id, pending.redirect_uri, pending.code_challenge, pending.email, inSeconds(AUTH_CODE_TTL))
      .run();
    const back = new URL(pending.redirect_uri);
    back.searchParams.set("code", authCode);
    if (pending.state) back.searchParams.set("state", pending.state);
    return new Response(null, { status: 302, headers: { Location: back.toString(), "Cache-Control": "no-store" } });
  }

  return page(400, "Can't sign in", `<p>Something went wrong. Go back to Claude and connect again.</p>`);
}

async function token(request, env, ctx) {
  const params = await readParams(request);
  const store = storeFor(request, env);
  const grant = params.get("grant_type");

  if (grant === "authorization_code") {
    const code = params.get("code") || "";
    const hash = await sha256(code);
    // Read and delete in one statement: a code works once, even if sent twice at the same moment.
    const row = await env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash = ? RETURNING *").bind(hash).first();
    if (!row || row.expires_at <= nowIso() || row.mode !== store.mode) return oauthError(400, "invalid_grant", "The code is wrong or expired.");
    if (params.get("client_id") !== row.client_id) return oauthError(400, "invalid_grant", "The code was issued to another app.");
    if (params.get("redirect_uri") && params.get("redirect_uri") !== row.redirect_uri) return oauthError(400, "invalid_grant", "redirect_uri doesn't match.");
    const verifier = params.get("code_verifier") || "";
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || (await s256(verifier)) !== row.code_challenge) {
      return oauthError(400, "invalid_grant", "PKCE check failed.");
    }
    if (!allowedUsers(env).includes(row.email)) return oauthError(400, "invalid_grant", "This person can't use the shop tools.");
    return issueTokens(env, ctx, store.mode, row.client_id, row.email);
  }

  if (grant === "refresh_token") {
    const hash = await sha256(params.get("refresh_token") || "");
    const row = await env.DB.prepare("DELETE FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh' RETURNING *").bind(hash).first();
    if (!row || row.expires_at <= nowIso() || row.mode !== store.mode) return oauthError(400, "invalid_grant", "Sign in again.");
    if (params.get("client_id") !== row.client_id) return oauthError(400, "invalid_grant", "The token was issued to another app.");
    if (!allowedUsers(env).includes(row.email)) return oauthError(400, "invalid_grant", "This person can't use the shop tools.");
    return issueTokens(env, ctx, store.mode, row.client_id, row.email);
  }

  return oauthError(400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
}

async function issueTokens(env, ctx, mode, clientId, email) {
  const access = randomToken(32);
  const refresh = randomToken(32);
  const now = nowIso();
  const insert = "INSERT INTO oauth_tokens (token_hash, kind, mode, client_id, email, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)";
  await env.DB.prepare(insert).bind(await sha256(access), "access", mode, clientId, email, inSeconds(ACCESS_TTL), now).run();
  await env.DB.prepare(insert).bind(await sha256(refresh), "refresh", mode, clientId, email, inSeconds(REFRESH_TTL), now).run();
  const done = cleanup(env);
  if (ctx && ctx.waitUntil) ctx.waitUntil(done);
  else await done;
  return json(200, { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: SCOPE });
}

// The signed-in person for an MCP request, or null.
export async function verifyAccess(request, env, store) {
  const m = (request.headers.get("Authorization") || "").match(/^Bearer\s+([A-Za-z0-9_-]{20,200})$/);
  if (!m || !env.DB) return null;
  const row = await env.DB.prepare("SELECT email, mode, expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'")
    .bind(await sha256(m[1]))
    .first();
  if (!row || row.expires_at <= nowIso() || row.mode !== store.mode) return null;
  if (!allowedUsers(env).includes(row.email)) return null;
  return { email: row.email };
}

async function cleanup(env) {
  const now = nowIso();
  try {
    await env.DB.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ?").bind(now).run();
    await env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").bind(now).run();
    await env.DB.prepare("DELETE FROM oauth_pending WHERE expires_at <= ?").bind(now).run();
    await env.DB.prepare("DELETE FROM oauth_sends WHERE at <= ?").bind(new Date(Date.now() - 86400 * 1000).toISOString()).run();
    // Registrations that never finished a sign-in within a day.
    await env.DB.prepare(
      "DELETE FROM oauth_clients WHERE created_at <= ? AND client_id NOT IN (SELECT client_id FROM oauth_tokens) AND client_id NOT IN (SELECT client_id FROM oauth_pending)",
    )
      .bind(new Date(Date.now() - 86400 * 1000).toISOString())
      .run();
  } catch (err) {
    console.error("oauth cleanup failed", err && err.message);
  }
}

// ---------- the sign-in email ----------

async function sendCode(env, email, code, appName, mode) {
  const test = mode === "production" ? "" : "[TEST] ";
  try {
    const res = await fetch(env.POSTMARK_API_URL || "https://api.postmarkapp.com/email", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Postmark-Server-Token": env.POSTMARK_STORE_TOKEN },
      body: JSON.stringify({
        From: env.ORDER_ALERT_FROM,
        To: email,
        Subject: `${test}Your Fresh For Less sign-in code: ${code}`,
        TextBody:
          `Your code is ${code}\n\n` +
          `Enter it on the sign-in page to let ${appName} use the Fresh For Less shop tools` +
          `${mode === "production" ? "" : " (Square Sandbox, for testing)"}. It works for 10 minutes.\n\n` +
          `If you didn't just try to connect Claude to the store, ignore this email: nothing happens without the code.\n`,
        MessageStream: env.ORDER_ALERT_STREAM || "outbound",
        Tag: "shop-tools-sign-in",
      }),
    });
    if (!res.ok) console.error("sign-in code email failed", res.status, (await res.text()).slice(0, 300));
    return res.ok;
  } catch (err) {
    console.error("sign-in code email failed", err && err.message);
    return false;
  }
}

// ---------- pages ----------

function emailPage(id, appName, mode, error = "") {
  return page(
    200,
    "Sign in to the shop tools",
    `<p><strong>${esc(appName)}</strong> wants to use the Fresh For Less online store tools: products, prices, stock and website orders${mode === "production" ? "" : " <strong>(Square Sandbox, for testing)</strong>"}.</p>
    <p>Enter your email and we'll send you a 6-digit code. Only the people who run the store can sign in.</p>
    ${error ? `<p role="alert" class="text-[#8C271E] font-semibold">${esc(error)}</p>` : ""}
    <form method="post" action="/api/shop/oauth/authorize" class="space-y-3">
      <input type="hidden" name="pending" value="${esc(id)}">
      <input type="hidden" name="step" value="email">
      <label class="block text-sm font-semibold text-stone-700" for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="email" required class="w-full border border-stone-300 rounded-lg px-3 py-2">
      <button type="submit" class="w-full bg-[#2D5A34] hover:bg-[#234729] text-white font-bold py-2.5 rounded-lg">Email me a code</button>
    </form>`,
  );
}

function codePage(id, email, error = "") {
  return page(
    200,
    "Check your email",
    `<p>If <strong>${esc(email)}</strong> can use the shop tools, we just sent it a 6-digit code. It works for 10 minutes.</p>
    ${error ? `<p role="alert" class="text-[#8C271E] font-semibold">${esc(error)}</p>` : ""}
    <form method="post" action="/api/shop/oauth/authorize" class="space-y-3">
      <input type="hidden" name="pending" value="${esc(id)}">
      <input type="hidden" name="step" value="code">
      <label class="block text-sm font-semibold text-stone-700" for="code">Code</label>
      <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required class="w-full border border-stone-300 rounded-lg px-3 py-2 text-xl tracking-widest">
      <button type="submit" class="w-full bg-[#2D5A34] hover:bg-[#234729] text-white font-bold py-2.5 rounded-lg">Sign in</button>
    </form>
    <form method="post" action="/api/shop/oauth/authorize">
      <input type="hidden" name="pending" value="${esc(id)}">
      <input type="hidden" name="step" value="email">
      <input type="hidden" name="email" value="${esc(email)}">
      <button type="submit" class="text-sm font-semibold text-[#2D5A34] hover:underline">Send a new code</button>
    </form>`,
  );
}

function page(status, title, body) {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(title)} | Fresh For Less</title>
  <meta name="robots" content="noindex">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/assets/site.css">
  <style>body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; font-size: 18px; }</style>
</head>
<body class="bg-[#FAFBF9] text-stone-800 min-h-screen flex items-center justify-center p-4 antialiased">
  <main class="w-full max-w-md bg-white border border-stone-200 rounded-2xl p-6 sm:p-8 shadow-xs space-y-4">
    <p class="font-bold text-[#2D5A34]">Fresh For Less</p>
    <h1 class="text-xl font-bold text-stone-900">${esc(title)}</h1>
    ${body}
  </main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

// ---------- helpers ----------

function redirectWithError(redirectUri, state, error, description) {
  const back = new URL(redirectUri);
  back.searchParams.set("error", error);
  if (description) back.searchParams.set("error_description", description);
  if (state) back.searchParams.set("state", state);
  return new Response(null, { status: 302, headers: { Location: back.toString(), "Cache-Control": "no-store" } });
}

async function readParams(request) {
  const type = request.headers.get("Content-Type") || "";
  if (type.includes("application/json")) {
    try {
      const body = await request.json();
      return new URLSearchParams(Object.entries(body || {}).map(([k, v]) => [k, String(v)]));
    } catch {
      return new URLSearchParams();
    }
  }
  return new URLSearchParams(await request.text());
}

function randomToken(bytes) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return base64url(b);
}

function randomInt(max) {
  // Rejection sampling, so every code is equally likely.
  const limit = Math.floor(0x100000000 / max) * max;
  for (;;) {
    const [n] = crypto.getRandomValues(new Uint32Array(1));
    if (n < limit) return n % max;
  }
}

function base64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function s256(verifier) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

function nowIso() {
  return new Date().toISOString();
}

function inSeconds(s) {
  return new Date(Date.now() + s * 1000).toISOString();
}

function json(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
  });
}

function oauthError(status, error, description) {
  return json(status, { error, error_description: description });
}

function text(status, body) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...CORS } });
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
