import proxyRequest from "../../middleware.js";

const CACHE_POLICIES = {
  status: "public, s-maxage=5, stale-while-revalidate=10",
  stats: "public, s-maxage=30, stale-while-revalidate=60",
};

export const publicSummaryHandler = (view) => ({
  async fetch(request) {
    const incoming = new URL(request.url);
    const publicRead = request.method === "GET" || request.method === "HEAD";
    if (!publicRead && !(view === "status" && request.method === "POST")) {
      return new Response(null, { status: 405 });
    }

    incoming.pathname = `/api/v1/${view}`;
    incoming.search = "";
    const upstream = await proxyRequest(new Request(incoming, request));
    const response = new Response(upstream.body, upstream);
    response.headers.delete("x-vercel-cache");

    if (publicRead && response.ok && !response.headers.has("Set-Cookie") &&
      !request.headers.has("Authorization")) {
      response.headers.set("Cache-Control", view === "stats"
        ? "public, max-age=30" : "public, max-age=0, must-revalidate");
      response.headers.set("Vercel-CDN-Cache-Control", CACHE_POLICIES[view]);
      for (const header of ["X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset"]) {
        response.headers.delete(header);
      }
    } else {
      response.headers.set("Vercel-CDN-Cache-Control", "no-store");
      response.headers.set("Cache-Control", "no-store");
    }
    return response;
  },
});
