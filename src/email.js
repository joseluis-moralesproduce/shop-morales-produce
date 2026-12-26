// Customer email to the store (e.g. hello@freshforlessnm.com) arrives here through
// Cloudflare Email Routing (rule action "Send to a Worker": shop-morales-produce)
// and is forwarded, unchanged, to every inbox in EMAIL_FORWARD_TO (comma-separated).
// Each inbox must be a verified destination address in Email Routing, or Cloudflare
// refuses that forward. Mail is only bounced when no inbox could take it.
// Each real customer message (not bounces or automatic replies) also goes on the store's to-do
// list as "Answer a customer email" (src/shop/tasks.js), so someone answers it.

import { openTask, roleName, dueAfter, safely, nameForEmail } from "./shop/tasks.js";

export async function handleEmail(message, env) {
  const inboxes = String(env.EMAIL_FORWARD_TO || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!inboxes.length) {
    console.error("Store email: EMAIL_FORWARD_TO is not set; bouncing mail to", message.to);
    message.setReject("This address is not taking mail right now. Please call (505) 717-5380.");
    return;
  }
  let delivered = 0;
  for (const inbox of inboxes) {
    try {
      await message.forward(inbox);
      delivered++;
    } catch (err) {
      console.error("Store email: forward failed for one inbox (is it verified in Email Routing?)", err && err.message);
    }
  }
  if (!delivered) {
    message.setReject("This message could not be delivered. Please call (505) 717-5380.");
    return;
  }
  if (automatic(message)) return;
  const h = (name) => (message.headers && message.headers.get(name)) || "";
  const from = decodeWords(h("From")) || message.from || "";
  const subject = decodeWords(h("Subject")) || "(no subject)";
  await safely("email task", () =>
    openTask(env, "production", {
      kind: "email",
      ref: h("Message-ID") || `${message.from} ${subject} ${new Date().toISOString().slice(0, 13)}`,
      title: "Answer a customer email",
      who: `${from}: ${subject}`.slice(0, 300),
      detail: `Sent to ${message.to}; forwarded to ${inboxes.map((x) => nameForEmail(env, x)).join(" and ")}.`,
      assignee: roleName(env, "store"),
      due_at: dueAfter(new Date(), 1).toISOString(),
    }),
  );
}

// Bounces, out-of-office replies and mailing lists don't need an answer.
function automatic(message) {
  const h = (name) => ((message.headers && message.headers.get(name)) || "").toLowerCase();
  const from = String(message.from || "").toLowerCase();
  if (!from || /mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounce/.test(from)) return true;
  if (h("auto-submitted") && h("auto-submitted") !== "no") return true;
  if (/bulk|list|junk|auto_reply/.test(h("precedence")) || h("list-id") || h("x-autoreply") || h("x-autorespond")) return true;
  return false;
}

// "=?UTF-8?B?...?=" / "=?UTF-8?Q?...?=" words in headers, as mail apps send accents.
export function decodeWords(s) {
  return String(s || "")
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (all, charset, enc, text) => {
      try {
        const bytes =
          enc.toUpperCase() === "B"
            ? Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
            : Uint8Array.from(text.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (m, x) => String.fromCharCode(parseInt(x, 16))), (c) => c.charCodeAt(0));
        return new TextDecoder(charset).decode(bytes);
      } catch {
        return all;
      }
    })
    .replace(/\s+/g, " ")
    .trim();
}
