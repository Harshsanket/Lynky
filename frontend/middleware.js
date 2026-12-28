import { proxyRequest } from "./src/server/proxy.js";
import { shortLinkTarget } from "./src/lib/redirect-path.js";

const DEFAULT_BACKEND_ORIGIN = "https://short-lynky-hs.vercel.app";

export const config = {
  matcher: ["/:code([0-9A-Za-z]{1,64})", "/api/v1", "/api/v1/((?!(?:stats|status)$).*)", "/sysadmin/api/:path*"],
};

/**
 * Vercel Edge Routing Middleware: forwards matched API/sysadmin traffic to
 * the isolated backend origin and injects the shared `x-lynky-proxy` header
 * when `INTERNAL_PROXY_SECRET` is set.
 */
export default async function middleware(request) {
  const incomingUrl = new URL(request.url);
  const target = shortLinkTarget(incomingUrl.pathname, request.method,
    process.env.VITE_TURNSTILE_REDIRECT_ENABLED?.trim() !== "false");
  if (target === "/redirect.html") return;
  if (!target && !/^\/(?:api\/v1|sysadmin\/api)(?:\/|$)/.test(incomingUrl.pathname)) return;
  const backendOrigin = (
    process.env.BACKEND_ORIGIN || DEFAULT_BACKEND_ORIGIN
  ).replace(/\/$/, "");
  const proxySecret = process.env.INTERNAL_PROXY_SECRET?.trim() || "";

  const targetUrl = new URL(backendOrigin);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(targetUrl.hostname);
  if (targetUrl.username || targetUrl.password ||
      (targetUrl.protocol !== "https:" &&
        (process.env.VERCEL === "1" || process.env.VERCEL_ENV === "production" || !local || targetUrl.protocol !== "http:"))) {
    return Response.json({ success: false, message: "A secure backend connection is required." }, { status: 503 });
  }
  targetUrl.pathname = target || incomingUrl.pathname;
  targetUrl.search = target ? "" : incomingUrl.search;
  return proxyRequest(request, targetUrl, { proxySecret, trustVercelIp: process.env.VERCEL === "1" });
}
