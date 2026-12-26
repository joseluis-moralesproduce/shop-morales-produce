// Square connection for the online store.
// The live store (freshforlessnm.com) uses the production Square account; every other host
// (preview builds, workers.dev, local dev) uses the Square Sandbox, so tests never charge anyone.
//   SQUARE_TOKEN_LIVE     (secret) production access token
//   SQUARE_TOKEN_SANDBOX  (secret) Sandbox access token
// Ids (online location, Website Shop category, website fields) come from scripts/shop/config.json,
// the same file the voice toolkit uses; shipping prices come from scripts/shop/shipping.json.

import config from "../../scripts/shop/config.json";
import shipping from "../../scripts/shop/shipping.json";

const SQUARE_VERSION = "2025-01-23";
const LIVE_HOSTS = new Set(["freshforlessnm.com", "www.freshforlessnm.com"]);

export function storeFor(request, env) {
  return storeForMode(LIVE_HOSTS.has(new URL(request.url).hostname) ? "production" : "sandbox", env);
}

// For work with no request to go by (the hourly to-do run, src/shop/tasks.js).
export function storeForMode(mode, env) {
  const live = mode === "production";
  return {
    mode,
    token: live ? env.SQUARE_TOKEN_LIVE : env.SQUARE_TOKEN_SANDBOX,
    base: live ? "https://connect.squareup.com" : "https://connect.squareupsandbox.com",
    ids: config[mode] || {},
    shipping: shippingFor(mode),
  };
}

export function shippingFor(mode) {
  const s = shipping[mode] || {};
  const fee = Number.isInteger(s.flat_fee_cents) && s.flat_fee_cents >= 0 ? s.flat_fee_cents : null;
  const freeOver = Number.isInteger(s.free_over_cents) && s.free_over_cents > 0 ? s.free_over_cents : null;
  return { available: fee !== null, name: s.name || "USPS shipping", fee_cents: fee, free_over_cents: freeOver };
}

export class SquareError extends Error {}

export async function square(store, method, path, body) {
  const res = await fetch(store.base + path, {
    method,
    headers: {
      Authorization: `Bearer ${store.token}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const detail = (data.errors || []).map((e) => `${e.code}: ${e.detail || ""}`).join("; ");
    throw new SquareError(`Square ${res.status} on ${method} ${path}${detail ? `: ${detail}` : ""}`);
  }
  return data;
}
