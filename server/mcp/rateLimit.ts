/**
 * Small in-memory rate limiter for the Claude connector endpoints.
 *
 * Fixed window per key. No timers: old entries are swept lazily as requests
 * arrive. One Railway instance serves the app, so in-process counting is
 * enough here.
 */

import type { Request, RequestHandler } from "express";

/**
 * Best guess at the caller's address behind Railway's proxy. Used only as a
 * rate-limit key, never for access decisions.
 */
export function clientIp(req: Request): string {
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) return realIp.trim();
  const forwarded = req.headers["x-forwarded-for"];
  const forwardedValue = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
  if (forwardedValue) {
    const parts = forwardedValue.split(",").map(p => p.trim()).filter(Boolean);
    // The last entry is the one added by the proxy closest to us.
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress ?? "unknown";
}

export type RateLimitOptions = {
  /** Label used in the error message and the log line. */
  name: string;
  windowMs: number;
  max: number;
  /** Bucket key for a request. Return null to skip limiting for it. */
  key: (req: Request) => string | null;
};

const SWEEP_EVERY = 500;

export function createRateLimiter(options: RateLimitOptions): RequestHandler {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  let sinceSweep = 0;

  return (req, res, next) => {
    const key = options.key(req);
    if (key == null) return next();

    const now = Date.now();
    if (++sinceSweep >= SWEEP_EVERY) {
      sinceSweep = 0;
      for (const [k, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(k);
    }

    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + options.windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    if (bucket.count > options.max) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      if (bucket.count === options.max + 1) {
        console.warn(`[mcp] rate_limited ${JSON.stringify({ limiter: options.name, key })}`);
      }
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({
        error: "too_many_requests",
        error_description: `Too many ${options.name} requests. Try again in ${retryAfter} seconds.`,
      });
      return;
    }
    next();
  };
}
