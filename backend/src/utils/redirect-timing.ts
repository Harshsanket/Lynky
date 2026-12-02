import type { Response } from "express";

/** Measure elapsed request time, including a failed dependency call. */
export async function timeRedirectStage<T>(res: Response, name: string, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await run();
  } finally {
    res.append("Server-Timing", `${name};dur=${(performance.now() - start).toFixed(2)}`);
  }
}
