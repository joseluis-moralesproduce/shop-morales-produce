// Voice tools (src/shop/tools.js through the MCP endpoint) against the Square Sandbox: preview then
// confirm, the ASK FIRST cases, stock, and the activity log. Adds one "ZZ Test ..." product and deletes it.
import { makeDb, postmark, caller, ok, done, allow, square } from "./lib.mjs";

const { db, DB } = makeDb();
const pm = await postmark();
const env = { DB, SQUARE_TOKEN_SANDBOX: "proxy-injected", POSTMARK_STORE_TOKEN: "pm-test", ORDER_ALERT_FROM: "Orders <orders@example.com>", POSTMARK_API_URL: pm.url, SHOP_TOOLS_USERS: "owner@example.com", CHECKOUT_LIMIT: allow, ASSETS: { fetch: () => new Response("") } };
const call = caller(env);
const NAME = `ZZ Test Chile Powder ${Date.now().toString(36)}`;

// Sign in (the full sign-in is covered by oauth.test.mjs)
const CB = "https://claude.ai/api/mcp/auth_callback";
const client = await (await call("/api/shop/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: [CB] }) })).json();
const verifier = "v".repeat(43);
const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
const page = await (await call("/api/shop/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: CB, state: "s", code_challenge: challenge, code_challenge_method: "S256" }))).text();
const pending = page.match(/name="pending" value="([^"]+)"/)[1];
const post = (f) => call("/api/shop/oauth/authorize", { method: "POST", body: new URLSearchParams(f) });
await post({ pending, step: "email", email: "owner@example.com" });
const back = (await post({ pending, step: "code", code: pm.mails.at(-1).TextBody.match(/\b(\d{6})\b/)[1] })).headers.get("Location");
const { access_token } = await (await call("/api/shop/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: new URL(back).searchParams.get("code"), redirect_uri: CB, client_id: client.client_id, code_verifier: verifier }) })).json();
ok("signed in", Boolean(access_token));

const tool = async (name, args = {}) => {
  const res = await call("/api/shop/mcp", { method: "POST", headers: { Authorization: "Bearer " + access_token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const b = await res.json();
  return { text: b.result.content[0].text, err: Boolean(b.result.isError) };
};

let t = await tool("shop_status");
ok("shop_status answers for the TEST store", !t.err && /TEST|Sandbox/i.test(t.text), t.text.slice(0, 200));
t = await tool("shop_list_products");
ok("shop_list_products", !t.err && t.text.length > 0);

const add = { name: NAME, price: "9", size: "8 oz", stock: 20, heat: "Medium", description: "Test only." };
t = await tool("shop_add_product", add);
ok("add: PREVIEW, nothing saved", /^PREVIEW/.test(t.text), t.text.split("\n")[0]);
t = await tool("shop_add_product", { ...add, confirm: true });
ok("add: saved", /^Saved/.test(t.text), t.text);
t = await tool("shop_add_product", { ...add, confirm: true });
ok("add again: refused as a duplicate", t.err, t.text);
t = await tool("shop_product_details", { product: NAME });
ok("details: hidden until it has a photo", !t.err && /hidden|off the website|not on the website/i.test(t.text), t.text.slice(0, 300));
t = await tool("shop_set_price", { product: NAME, price: "7.50" });
ok("price going down: ASK FIRST", /ASK FIRST/.test(t.text), t.text.split("\n")[0]);
t = await tool("shop_set_price", { product: NAME, price: "11", confirm: true });
ok("price up: saved", /\$11\.00/.test(t.text), t.text);
t = await tool("shop_set_stock", { product: NAME, quantity: -5, mode: "add", confirm: true });
ok("stock -5: 15 left", /15 in stock/.test(t.text), t.text);
t = await tool("shop_set_stock", { product: NAME, quantity: -50, mode: "add" });
ok("stock below zero refused", t.err, t.text);
t = await tool("shop_update_product", { product: NAME, pickup_only: true, featured: true, confirm: true });
ok("update details: saved", /^Saved/.test(t.text), t.text);
t = await tool("shop_show_product", { product: NAME });
ok("show: warns it has no photo", /NO PHOTO/.test(t.text), t.text.split("\n")[0]);
t = await tool("shop_hide_product", { product: NAME });
ok("hide: already off the website", /already off/.test(t.text), t.text);
t = await tool("shop_orders", { include_done: true, days: 60 });
ok("shop_orders answers", !t.err);
t = await tool("shop_mark_order_done", { order: "WEB-NOPE0000" });
ok("unknown order refused", t.err, t.text);
const log = db.prepare("SELECT email, tool FROM tool_log").all();
ok("saved changes are logged with who made them", log.length >= 4 && log.every((r) => r.email === "owner@example.com"), JSON.stringify(log));

// Clean up: delete this run's test item (voice tools can't add photos, so it has none of its own)
const items = ((await square("/catalog/search", { method: "POST", body: JSON.stringify({ object_types: ["ITEM"], query: { exact_query: { attribute_name: "name", attribute_value: NAME } } }) })).objects || []);
for (const it of items) {
  if (it.item_data.name === NAME && !(it.item_data.image_ids || []).length) await square(`/catalog/object/${it.id}`, { method: "DELETE" });
}
const still = ((await square("/catalog/search", { method: "POST", body: JSON.stringify({ object_types: ["ITEM"], query: { exact_query: { attribute_name: "name", attribute_value: NAME } } }) })).objects || []);
ok("test product deleted", items.length === 1 && still.length === 0, `${items.length} found, ${still.length} left`);
done(pm.close);
