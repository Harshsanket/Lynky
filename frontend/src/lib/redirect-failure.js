export function redirectDocument({ development = true, data = "", message = "" } = {}) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <meta name="referrer" content="no-referrer" />
    <meta name="theme-color" content="#f1ece0" />
    <link rel="icon" type="image/svg+xml" href="/lynky-redirect.svg" />
    <title>Open a Lynky link</title>
    ${development ? "" : '<link rel="stylesheet" href="/assets/redirect-shell.css">'}
  </head>
  <body>
    <div id="redirect-root"${data}>${message}</div>
    <noscript>Enable JavaScript to verify and open this link.</noscript>
    <script type="module" src="${development ? "/src/redirect-main.js" : "/assets/redirect-shell.js"}"></script>
  </body>
</html>`;
}

// Render a retryable document for browser navigations only.
export async function redirectFailure(response, visitCode, { development = false, now = Date.now() } = {}) {
  if (!/^[a-zA-Z0-9]{1,64}$/.test(visitCode)) return response;
  const failure = await response.json().catch(() => null);
  const until = failure?.code === "short_link_missing" && Number.isFinite(failure.cacheForMs)
    ? now + Math.min(10_000, Math.max(0, failure.cacheForMs)) : 0;
  const missing = response.status === 404 || response.status === 410;
  const errorHeaders = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  const retry = response.headers.get("retry-after");
  if (retry) errorHeaders.set("Retry-After", retry);
  const data = ` data-code="${visitCode}" data-status="${response.status}" data-until="${until}"`;
  const message = missing ? "The short link is unavailable or expired." : "Could not open this link.";
  return new Response(redirectDocument({ development, data, message }),
    { status: response.status, headers: errorHeaders });
}
