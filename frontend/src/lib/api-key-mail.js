// Mail handlers may retain drafts. Only send public setup instructions.
const SUBJECT = "Lynky API setup instructions";

export const buildApiKeyMailto = ({
  apiBaseUrl,
  apiGuideUrl,
  monthlyLimit,
}) => {
  const baseUrl = String(apiBaseUrl ?? "").replace(/\/+$/, "");
  const limit = Number(monthlyLimit);
  const limitLabel = Number.isFinite(limit)
    ? limit.toLocaleString("en-US")
    : String(monthlyLimit ?? "");

  const body = `Get your API key separately through a secure channel. Keep it private.

How to use it:
1. Shorten a link: POST ${baseUrl}/api/v1/api/urls
   Header: Authorization: Bearer <your key>
   Body: {"url": "https://example.com/your-long-link"}
   The response returns the short link.
2. Check usage any time: GET ${baseUrl}/api/v1/api/stats/usage
   Monthly limit: ${limitLabel} links, resetting each month.

Full API guide: ${apiGuideUrl}`;

  return {
    subject: SUBJECT,
    body,
    href: `mailto:?subject=${encodeURIComponent(
      SUBJECT
    )}&body=${encodeURIComponent(body)}`,
  };
};
