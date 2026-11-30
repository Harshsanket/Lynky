const DEFAULT_BACKEND_ORIGIN = "https://short-lynky-hs.vercel.app";

export const config = {
  matcher: ["/api/v1", "/api/v1/((?!(?:stats|status)$).*)", "/sysadmin/api/:path*"],
};

/**
 * Vercel Edge Routing Middleware: forwards matched API/sysadmin traffic to
 * the isolated backend origin and injects the shared `x-lynky-proxy` header
 * when `INTERNAL_PROXY_SECRET` is set.
 */
export default async function middleware(request) {
  const backendOrigin = (
    process.env.BACKEND_ORIGIN || DEFAULT_BACKEND_ORIGIN
  ).replace(/\/$/, "");
  const proxySecret = process.env.INTERNAL_PROXY_SECRET?.trim() || "";

  const incomingUrl = new URL(request.url);
  const targetUrl = new URL(backendOrigin);
  if (process.env.VERCEL === "1" && incomingUrl.pathname.startsWith("/sysadmin/api/") && targetUrl.protocol !== "https:") {
    return Response.json({ success: false, message: "Sysadmin requires a secure backend connection." }, { status: 503 });
  }
  targetUrl.pathname = incomingUrl.pathname;
  targetUrl.search = incomingUrl.search;

  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("connection");
  headers.delete("content-length");
  headers.delete("x-lynky-proxy");
  headers.delete("x-lynky-client-ip");

  if (proxySecret) {
    headers.set("x-lynky-proxy", proxySecret);
    // Vercel overwrites X-Forwarded-For at the second project boundary.
    const clientIp = process.env.VERCEL === "1"
      ? request.headers.get("x-vercel-forwarded-for")
      : null;
    if (clientIp) headers.set("x-lynky-client-ip", clientIp);
  }

  headers.set("x-forwarded-host", incomingUrl.host);

  const hasBody = request.method !== "GET" && request.method !== "HEAD";

  return fetch(targetUrl, {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    ...(hasBody && request.body ? { duplex: "half" } : {}),
    ...(incomingUrl.pathname === "/sysadmin/api/metrics/providers" ? { signal: request.signal } : {}),
    redirect: "manual",
  });
}
