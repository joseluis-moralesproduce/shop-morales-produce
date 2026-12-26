// Voice tools sign-in (src/shop/oauth.js) and the MCP endpoint's auth: discovery, registration,
// email codes and their limits, PKCE, single-use codes, refresh rotation, cutting a user off.
import { makeDb, postmark, caller, ok, done, BASE } from "./lib.mjs";

const { db, DB } = makeDb();
const pm = await postmark();
const env = {
  DB,
  SHOP_TOOLS_USERS: "owner@example.com,helper@example.com",
  POSTMARK_STORE_TOKEN: "pm-test",
  ORDER_ALERT_FROM: "Fresh For Less Orders <orders@example.com>",
  POSTMARK_API_URL: pm.url,
  CHECKOUT_LIMIT: { async limit() { return { success: true }; } },
  ASSETS: { fetch: () => new Response("asset") },
};
const call = caller(env);
const CB = "https://claude.ai/api/mcp/auth_callback";
const json = (body) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const form = (f) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(f) });
const lastCode = () => pm.mails.at(-1).TextBody.match(/\b(\d{6})\b/)[1];

// Discovery
let r = await call("/api/shop/mcp", json({}));
ok("MCP without a token: 401 pointing at the metadata", r.status === 401 && /resource_metadata=/.test(r.headers.get("WWW-Authenticate") || ""));
const prm = await (await call("/.well-known/oauth-protected-resource/api/shop/mcp")).json();
ok("protected resource metadata", prm.resource === BASE + "/api/shop/mcp" && prm.authorization_servers[0] === BASE);
const asm = await (await call("/.well-known/oauth-authorization-server")).json();
ok("authorization server metadata (S256 only)", asm.token_endpoint === BASE + "/api/shop/oauth/token" && asm.code_challenge_methods_supported.join() === "S256");

// Registration: only Claude (or localhost) callbacks
r = await call("/api/shop/oauth/register", json({ client_name: "Evil", redirect_uris: ["https://evil.example/cb"] }));
ok("register with a foreign callback refused", r.status === 400);
r = await call("/api/shop/oauth/register", json({ client_name: "Claude", redirect_uris: [CB], token_endpoint_auth_method: "none" }));
const client = await r.json();
ok("register Claude", r.status === 201 && client.client_id.startsWith("ffl_"));

const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
const q = { response_type: "code", client_id: client.client_id, redirect_uri: CB, state: "st8", code_challenge: challenge, code_challenge_method: "S256", scope: "shop" };
const start = async () => {
  const html = await (await call("/api/shop/oauth/authorize?" + new URLSearchParams(q))).text();
  return html.match(/name="pending" value="([^"]+)"/)[1];
};
const post = (f) => call("/api/shop/oauth/authorize", form(f));

r = await call("/api/shop/oauth/authorize?" + new URLSearchParams({ ...q, redirect_uri: "https://claude.ai/other" }));
ok("unregistered callback: error page, no redirect", r.status === 400 && !r.headers.get("Location"));
r = await call("/api/shop/oauth/authorize?" + new URLSearchParams(q));
ok("sign-in page can't be framed", r.status === 200 && r.headers.get("X-Frame-Options") === "DENY" && /Email me a code/.test(await r.text()));

// A stranger sees the same page but gets no email
let p = await start();
let html = await (await post({ pending: p, step: "email", email: "stranger@example.com" })).text();
ok("stranger: same 'check your email' page, no email sent", /Check your email/.test(html) && pm.mails.length === 0);

// The owner signs in
p = await start();
await post({ pending: p, step: "email", email: "Owner@Example.com" });
const code = lastCode();
ok("code emailed (store sender, [TEST] off the live site)", pm.mails.at(-1).To === "owner@example.com" && /\[TEST\]/.test(pm.mails.at(-1).Subject));
r = await post({ pending: p, step: "code", code: String((Number(code) + 1) % 1e6).padStart(6, "0") });
ok("wrong code refused", /didn&#39;t match/.test(await r.text()));
r = await post({ pending: p, step: "code", code });
const loc = r.headers.get("Location") || "";
ok("right code: back to Claude with code and state", r.status === 302 && loc.startsWith(CB) && new URL(loc).searchParams.get("state") === "st8");
r = await post({ pending: p, step: "code", code });
ok("a finished sign-in can't be used again", r.status === 400);

// Tokens
const tok = (f) => call("/api/shop/oauth/token", form(f));
const authCode = new URL(loc).searchParams.get("code");
r = await tok({ grant_type: "authorization_code", code: authCode, redirect_uri: CB, code_verifier: verifier });
ok("token request without client_id refused", r.status === 400);
r = await tok({ grant_type: "authorization_code", code: authCode, redirect_uri: CB, client_id: client.client_id, code_verifier: "x".repeat(43) });
ok("wrong PKCE verifier refused", r.status === 400);
r = await tok({ grant_type: "authorization_code", code: authCode, redirect_uri: CB, client_id: client.client_id, code_verifier: verifier });
ok("the code was burned by the failed try", r.status === 400);

p = await start();
await post({ pending: p, step: "email", email: "owner@example.com" });
const code2 = new URL((await post({ pending: p, step: "code", code: lastCode() })).headers.get("Location")).searchParams.get("code");
r = await tok({ grant_type: "authorization_code", code: code2, redirect_uri: CB, client_id: client.client_id, code_verifier: verifier });
let tokens = await r.json();
ok("code + verifier: access and refresh tokens", r.status === 200 && tokens.access_token && tokens.refresh_token && tokens.expires_in === 3600);
r = await tok({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
const t2 = await r.json();
ok("refresh gives new tokens", r.status === 200 && t2.access_token !== tokens.access_token);
r = await tok({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
ok("the old refresh token no longer works", r.status === 400);
tokens = t2;
ok("tokens are stored only as hashes", !JSON.stringify(db.prepare("SELECT * FROM oauth_tokens").all()).includes(tokens.access_token));

// MCP with the token
const rpc = async (method, params, token = tokens.access_token) => {
  const res = await call("/api/shop/mcp", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
};
let x = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
ok("initialize (TEST store, shopper text marked as data)", x.body.result.protocolVersion === "2025-06-18" && /TEST store/.test(x.body.result.instructions) && /«/.test(x.body.result.instructions));
x = await rpc("tools/list", {});
ok("14 tools, all shop_*", x.body.result.tools.length === 14 && x.body.result.tools.every((t) => t.name.startsWith("shop_")));
x = await rpc("tools/list", {}, "bogus-token-bogus-token-bogus");
ok("bad token: 401", x.status === 401);
env.SHOP_TOOLS_USERS = "helper@example.com";
x = await rpc("tools/list", {});
ok("removed user is cut off at once", x.status === 401);
env.SHOP_TOOLS_USERS = "owner@example.com,helper@example.com";

// Limits: a resend doesn't reset tries; 3 codes per sign-in; 5 code emails per address per hour
db.exec("DELETE FROM oauth_sends");
pm.mails.length = 0;
p = await start();
await post({ pending: p, step: "email", email: "owner@example.com" });
for (let i = 0; i < 3; i++) await post({ pending: p, step: "code", code: "000001" });
await post({ pending: p, step: "email", email: "owner@example.com" });
html = await (await post({ pending: p, step: "code", code: "000002" })).text();
ok("resend keeps the tries count (1 left after 4)", /1 try left/.test(html));
r = await post({ pending: p, step: "code", code: "000003" });
ok("5th wrong try ends the sign-in", r.status === 429);
p = await start();
for (let i = 0; i < 3; i++) await post({ pending: p, step: "email", email: "owner@example.com" });
r = await post({ pending: p, step: "email", email: "owner@example.com" });
ok("4th code in one sign-in refused", r.status === 429 && pm.mails.length === 5);
p = await start();
r = await post({ pending: p, step: "email", email: "owner@example.com" });
ok("6th code email in an hour refused", r.status === 429 && pm.mails.length === 5);

// Without the store's Postmark token, sign-in says it isn't set up
delete env.POSTMARK_STORE_TOKEN;
db.exec("DELETE FROM oauth_sends");
p = await start();
html = await (await post({ pending: p, step: "email", email: "owner@example.com" })).text();
ok("no store email set up: says so", /isn&#39;t set up|isn't set up/.test(html));

done(pm.close);
