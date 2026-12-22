import { redirectFailure } from "../lib/redirect-failure.js";
import { readResolverCode } from "../lib/redirect-path.js";

export async function proxyRequest(request, targetUrl, {
  proxySecret = "", trustVercelIp = false, development = false,
} = {}) {
  const visitCode = readResolverCode(targetUrl.pathname);
  // Redirects require neither session cookies nor authorization. Forward only
  // request metadata used by the resolver and its body parser.
  const headers = visitCode ? new Headers() : new Headers(request.headers);
  if (visitCode) {
    for (const key of ["content-type", "content-encoding", "origin", "x-request-id"]) {
      const value = request.headers.get(key);
      if (value !== null) headers.set(key, value);
    }
  } else {
    for (const key of ["host", "connection", "content-length", "x-lynky-proxy", "x-lynky-client-ip"]) {
      headers.delete(key);
    }
  }

  if (proxySecret) {
    headers.set("x-lynky-proxy", proxySecret);
    // Vercel overwrites X-Forwarded-For at the second project boundary.
    const clientIp = trustVercelIp
      ? request.headers.get("x-vercel-forwarded-for")
      : null;
    if (clientIp) headers.set("x-lynky-client-ip", clientIp);
  }

  headers.set("x-forwarded-host", new URL(request.url).host);

  const hasBody = request.method !== "GET" && request.method !== "HEAD";

  const response = await fetch(targetUrl, {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    ...(hasBody && request.body ? { duplex: "half" } : {}),
    ...(targetUrl.pathname === "/sysadmin/api/metrics/providers" ? { signal: request.signal } : {}),
    redirect: "manual",
  }).catch((error) => {
    if (!visitCode || request.signal.aborted) throw error;
    return Response.json({ success: false, message: "Link service unavailable." }, {
      status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "5" },
    });
  });

  // A browser form submission needs a document on failure. API clients keep JSON.
  if (!visitCode || response.status < 400 || request.method === "HEAD" ||
      !request.headers.get("accept")?.includes("text/html")) return response;

  return redirectFailure(response, visitCode, { development });
}
