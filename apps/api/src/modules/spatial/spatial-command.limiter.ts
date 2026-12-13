interface TokenBucket {
  tokens: number;
  lastRefill: number;
}

/**
 * Per-(roomId, userId) token bucket limiter protecting spatial mutation Socket.IO handlers
 * (`spatial:move`, `spatial:seat:occupy`, `spatial:seat:vacate`) from spam bursts.
 *
 * Snapshot recovery (`spatial:state:request`) is intentionally NOT gated by this limiter
 * so clients can always reconcile state under contention.
 */
export class SpatialCommandLimiter {
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly maxTokens: number;
  private readonly refillIntervalMs: number;
  private gcTimer: NodeJS.Timeout | null = null;

  /**
   * @param maxTokens Maximum burst spatial mutation commands allowed per user in a room (default: 10)
   * @param windowMs Time window in ms for full token replenishment (default: 4000ms => 2.5 cmds/sec sustained)
   */
  constructor(maxTokens = 10, windowMs = 4000) {
    this.maxTokens = maxTokens;
    this.refillIntervalMs = windowMs / maxTokens;

    this.gcTimer = setInterval(() => this.cleanup(), 60000);
    if (this.gcTimer.unref) {
      this.gcTimer.unref();
    }
  }

  public tryConsume(roomId: string, userId: string): boolean {
    const key = `${roomId}:${userId}`;
    const now = Date.now();
    let bucket = this.buckets.get(key);

    if (!bucket) {
      bucket = { tokens: this.maxTokens - 1, lastRefill: now };
      this.buckets.set(key, bucket);
      return true;
    }

    const elapsed = now - bucket.lastRefill;
    const tokensToAdd = elapsed / this.refillIntervalMs;

    if (tokensToAdd > 0) {
      bucket.tokens = Math.min(this.maxTokens, bucket.tokens + tokensToAdd);
      bucket.lastRefill = now;
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }

    return false;
  }

  public clearRoom(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const key of this.buckets.keys()) {
      if (key.startsWith(prefix)) {
        this.buckets.delete(key);
      }
    }
  }

  public clear(): void {
    this.buckets.clear();
  }

  private cleanup(): void {
    const now = Date.now();
    const expiryMs = 60000;
    for (const [key, bucket] of this.buckets.entries()) {
      if (now - bucket.lastRefill > expiryMs) {
        this.buckets.delete(key);
      }
    }
  }

  public destroy(): void {
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }
    this.buckets.clear();
  }
}

export const spatialCommandLimiter = new SpatialCommandLimiter();
