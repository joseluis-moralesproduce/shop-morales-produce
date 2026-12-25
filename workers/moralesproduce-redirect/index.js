// Not in use since 2026-12-25: moralesproduce.com and www.moralesproduce.com now run the by-the-case
// store (repo moralesproduce-wholesale), which forwards the old retail paths itself.
// Kept as a way back: attached to those domains, this sends every path to the same path on
// freshforlessnm.com, where the Fresh For Less store moved on 2026-12-18.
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
