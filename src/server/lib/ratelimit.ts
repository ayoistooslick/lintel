interface Bucket {
  hits: number[];
}

const buckets = new Map<string, Bucket>();

export interface RateLimitResult {
  ok: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/** Sliding-window limiter, keyed by caller-chosen string (ip + route). */
export function rateLimit(key: string, limit: number, windowMs: number): RateLimitResult {
  const nowMs = Date.now();
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { hits: [] };
    buckets.set(key, bucket);
  }
  bucket.hits = bucket.hits.filter((t) => nowMs - t < windowMs);
  if (bucket.hits.length >= limit) {
    const oldest = bucket.hits[0] ?? nowMs;
    return {
      ok: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000)),
    };
  }
  bucket.hits.push(nowMs);
  return { ok: true, remaining: limit - bucket.hits.length, retryAfterSeconds: 0 };
}

/** Periodically drop idle buckets so memory stays bounded. */
export function startRateLimitJanitor(intervalMs = 5 * 60_000): () => void {
  const timer = setInterval(() => {
    const nowMs = Date.now();
    for (const [key, bucket] of buckets) {
      if (bucket.hits.length === 0 || nowMs - (bucket.hits[bucket.hits.length - 1] ?? 0) > intervalMs) {
        buckets.delete(key);
      }
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
