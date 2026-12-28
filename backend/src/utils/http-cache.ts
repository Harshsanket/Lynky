import type { Response } from "express";

const CDN_HEADER = "Vercel-CDN-Cache-Control";

// A backend CDN hit would skip proxy authentication. Public summaries are
// cacheable only at the frontend, after it has authenticated to this origin.
export const setNoStoreHeaders = (res: Response): void => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(CDN_HEADER, "no-store");
};

export const setRedirectResponseHeaders = (res: Response): void => {
  setNoStoreHeaders(res);
  res.setHeader("Referrer-Policy", "no-referrer");
};
