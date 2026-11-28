/**
 * Token bucket matching Thingiverse's documented limit of 300 requests per 5 minutes.
 * Buckets are keyed per access token, because the limit applies per token and the
 * stateless server builds a fresh client for every request.
 */
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.last = now();
  }

  private refill() {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + (t - this.last) * this.refillPerMs);
    this.last = t;
  }

  /** Milliseconds to wait until a token is available (0 if one is available now). Consumes the token. */
  take(): number {
    this.refill();
    this.tokens -= 1;
    if (this.tokens >= 0) return 0;
    return Math.ceil(-this.tokens / this.refillPerMs);
  }
}

const WINDOW_MS = 5 * 60 * 1000;
const LIMIT = 300;
const MAX_BUCKETS = 10_000;
const buckets = new Map<string, TokenBucket>();

export function bucketFor(key: string): TokenBucket {
  let bucket = buckets.get(key);
  if (!bucket) {
    if (buckets.size >= MAX_BUCKETS) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
    bucket = new TokenBucket(LIMIT, LIMIT / WINDOW_MS);
    buckets.set(key, bucket);
  }
  return bucket;
}
