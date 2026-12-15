import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Logger } from 'pino';
import type { RedisManager } from '../config/redis';
import { ApiError } from '../utils/ApiError';
import { logger as defaultLogger } from '../utils/logger';

export interface RateLimitEntry {
  readonly count: number;
  readonly resetAtMs: number;
}

export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<RateLimitEntry>;
}

export class MemoryRateLimitStore implements RateLimitStore {
  private readonly store = new Map<string, RateLimitEntry>();

  public async increment(key: string, windowMs: number): Promise<RateLimitEntry> {
    const now = Date.now();
    const existing = this.store.get(key);

    if (!existing || existing.resetAtMs <= now) {
      const fresh: RateLimitEntry = {
        count: 1,
        resetAtMs: now + windowMs,
      };
      this.store.set(key, fresh);
      this.pruneIfLarge(now);
      return fresh;
    }

    const updated: RateLimitEntry = {
      count: existing.count + 1,
      resetAtMs: existing.resetAtMs,
    };
    this.store.set(key, updated);
    return updated;
  }

  public clear(): void {
    this.store.clear();
  }

  private pruneIfLarge(now: number): void {
    if (this.store.size <= 1000) return;
    for (const [entryKey, entry] of this.store.entries()) {
      if (entry.resetAtMs <= now) {
        this.store.delete(entryKey);
      }
    }
  }
}

export class RedisRateLimitStore implements RateLimitStore {
  private readonly redis: RedisManager;
  private readonly prefix: string;

  constructor(redis: RedisManager, prefix = 'ratelimit') {
    this.redis = redis;
    this.prefix = prefix;
  }

  public async increment(key: string, windowMs: number): Promise<RateLimitEntry> {
    if (!this.redis.isReady()) {
      throw new Error('Redis is not ready for rate limiting');
    }

    const namespacedKey = `${this.prefix}:${key}`;
    const count = await this.redis.client.incr(namespacedKey);

    let ttlMs: number;
    if (count === 1) {
      await this.redis.client.pexpire(namespacedKey, windowMs);
      ttlMs = windowMs;
    } else {
      ttlMs = await this.redis.client.pttl(namespacedKey);
      if (ttlMs < 0) {
        await this.redis.client.pexpire(namespacedKey, windowMs);
        ttlMs = windowMs;
      }
    }

    return {
      count,
      resetAtMs: Date.now() + ttlMs,
    };
  }
}

export interface RateLimiterOptions {
  readonly name: string;
  readonly windowMs: number;
  readonly max: number;
  readonly message?: string;
  readonly enabled?: boolean;
  readonly redis?: RedisManager;
  readonly fallbackStore?: RateLimitStore;
  readonly logger?: Logger;
  readonly keyGenerator?: (req: Request) => string;
}

export function defaultIpKeyGenerator(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

export function createRateLimiter(options: RateLimiterOptions): RequestHandler {
  const enabled = options.enabled ?? true;
  const log = options.logger ?? defaultLogger;
  const fallbackStore = options.fallbackStore ?? new MemoryRateLimitStore();
  const redisStore = options.redis
    ? new RedisRateLimitStore(options.redis, `ratelimit:${options.name}`)
    : null;
  const keyGenerator = options.keyGenerator ?? defaultIpKeyGenerator;

  let warnedFallback = false;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!enabled) {
      next();
      return;
    }

    const rawKey = `${options.name}:${keyGenerator(req)}`;

    const run = async (): Promise<void> => {
      let entry: RateLimitEntry;
      let backend: 'redis' | 'memory-fallback' = 'memory-fallback';

      if (redisStore && options.redis?.isReady()) {
        try {
          entry = await redisStore.increment(rawKey, options.windowMs);
          backend = 'redis';
          warnedFallback = false;
        } catch (err: unknown) {
          if (!warnedFallback) {
            warnedFallback = true;
            log.warn(
              {
                limiter: options.name,
                error: err instanceof Error ? err.message : String(err),
              },
              'Redis rate-limit store failed; falling back to local memory store',
            );
          }
          entry = await fallbackStore.increment(rawKey, options.windowMs);
        }
      } else {
        if (options.redis && !warnedFallback) {
          warnedFallback = true;
          log.warn(
            {
              limiter: options.name,
              redisStatus: options.redis.getDiagnostics().status,
            },
            'Redis unavailable for rate limiting; enforcing local memory fallback limiter',
          );
        }
        entry = await fallbackStore.increment(rawKey, options.windowMs);
      }

      const remaining = Math.max(0, options.max - entry.count);
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAtMs - Date.now()) / 1000));

      res.setHeader('X-RateLimit-Limit', String(options.max));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(entry.resetAtMs / 1000)));
      res.setHeader('X-RateLimit-Store', backend);

      if (entry.count > options.max) {
        res.setHeader('Retry-After', String(retryAfterSeconds));
        next(
          ApiError.tooManyRequests(
            options.message ?? 'Too many requests, please try again later',
          ),
        );
        return;
      }

      next();
    };

    run().catch(next);
  };
}

export function createAuthRateLimiter(params: {
  readonly redis?: RedisManager;
  readonly enabled: boolean;
  readonly logger?: Logger;
}): RequestHandler {
  return createRateLimiter({
    name: 'auth',
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: 'Too many authentication attempts. Please try again in 15 minutes.',
    enabled: params.enabled,
    redis: params.redis,
    logger: params.logger,
  });
}

export function createAuditRateLimiter(params: {
  readonly redis?: RedisManager;
  readonly enabled: boolean;
  readonly logger?: Logger;
}): RequestHandler {
  return createRateLimiter({
    name: 'audit',
    windowMs: 60 * 1000,
    max: 15,
    message: 'Audit quota rate limit reached. Please wait a minute before running more audits.',
    enabled: params.enabled,
    redis: params.redis,
    logger: params.logger,
    keyGenerator: (req: Request): string => {
      if (req.user) {
        return `${req.user.workspaceId}:${req.user.id}`;
      }
      return defaultIpKeyGenerator(req);
    },
  });
}

export function createApiRateLimiter(params: {
  readonly redis?: RedisManager;
  readonly enabled: boolean;
  readonly logger?: Logger;
}): RequestHandler {
  return createRateLimiter({
    name: 'api',
    windowMs: 60 * 1000,
    max: 120,
    message: 'Too many API requests. Please slow down.',
    enabled: params.enabled,
    redis: params.redis,
    logger: params.logger,
  });
}

