// moralesproduce.com and www.moralesproduce.com: the Fresh For Less store moved to
// freshforlessnm.com on 2026-12-18, so every path is sent to the same path there.
// This Worker is the placeholder for the future Morales Produce wholesale site.
const STORE = "https://freshforlessnm.com";

export default {
  fetch(request) {
    const url = new URL(request.url);
    // 301 for normal page loads; 308 keeps the method and body for anything else (old form posts).
    const status = request.method === "GET" || request.method === "HEAD" ? 301 : 308;
    return new Response(null, {
      status,
      headers: { Location: STORE + url.pathname + url.search, "Cache-Control": "public, max-age=86400" },
    });
  },
};
