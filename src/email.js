// Customer email to the store (e.g. hello@freshforlessnm.com) arrives here through
// Cloudflare Email Routing (rule action "Send to a Worker": shop-morales-produce)
// and is forwarded, unchanged, to every inbox in EMAIL_FORWARD_TO (comma-separated).
// Each inbox must be a verified destination address in Email Routing, or Cloudflare
// refuses that forward. Mail is only bounced when no inbox could take it.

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
  if (!delivered) message.setReject("This message could not be delivered. Please call (505) 717-5380.");
}
