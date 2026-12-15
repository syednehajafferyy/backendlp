import Redis, { type RedisOptions } from 'ioredis';
import type { Logger } from 'pino';
import { logger as defaultLogger } from '../utils/logger';

export type RedisConnectionState =
  | 'idle'
  | 'connecting'
  | 'ready'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

export interface RedisDiagnostics {
  readonly available: boolean;
  readonly status: RedisConnectionState;
  readonly target: string;
  readonly lastConnectedAt: string | null;
  readonly lastError: string | null;
  readonly lastErrorAt: string | null;
  readonly diagnostic: string;
}

export interface RedisHealthResult extends RedisDiagnostics {
  readonly latencyMs: number | null;
}

export interface RedisClientLike {
  readonly status: string;
  connect(): Promise<void>;
  ping(): Promise<string>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, expiryMode: 'EX', time: number): Promise<'OK' | null>;
  del(key: string): Promise<number>;
  incr(key: string): Promise<number>;
  pexpire(key: string, milliseconds: number): Promise<number>;
  pttl(key: string): Promise<number>;
  quit(): Promise<string>;
  disconnect(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface RedisManager {
  readonly client: RedisClientLike;
  isReady(): boolean;
  connect(): Promise<boolean>;
  disconnect(): Promise<void>;
  getDiagnostics(): RedisDiagnostics;
  checkHealth(timeoutMs?: number): Promise<RedisHealthResult>;
}

function maskRedisTarget(redisUrl: string): string {
  try {
    const parsed = new URL(redisUrl);
    const port = parsed.port || '6379';
    return `${parsed.protocol}//${parsed.hostname}:${port}`;
  } catch {
    return 'invalid-redis-url';
  }
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const code = 'code' in err && typeof err.code === 'string' ? err.code : null;
    if (code && !err.message.includes(code)) {
      return `${code}: ${err.message}`;
    }
    return err.message || code || 'Unknown Redis error';
  }
  return String(err);
}

function buildDiagnosticHint(state: RedisConnectionState, lastError: string | null): string {
  if (state === 'ready') {
    return 'Redis connection is active and ready.';
  }
  if (lastError && lastError.includes('ECONNREFUSED')) {
    return 'Redis server is not reachable (ECONNREFUSED). Install/start Memurai Developer (winget install --id Memurai.MemuraiDeveloper -e) or WSL2 redis-server on 127.0.0.1:6379.';
  }
  if (state === 'idle') {
    return 'Redis client has not connected yet (lazyConnect enabled).';
  }
  return lastError
    ? `Redis unavailable (${state}): ${lastError}`
    : `Redis unavailable (${state}).`;
}

export interface CreateRedisManagerOptions {
  readonly redisUrl: string;
  readonly logger?: Logger;
  readonly clientFactory?: (url: string, options: RedisOptions) => RedisClientLike;
}

function wrapIoRedis(raw: Redis): RedisClientLike {
  return {
    get status(): string {
      return raw.status;
    },
    connect: (): Promise<void> => raw.connect(),
    ping: (): Promise<string> => raw.ping(),
    get: (key: string): Promise<string | null> => raw.get(key),
    set: (
      key: string,
      value: string,
      expiryMode: 'EX',
      time: number,
    ): Promise<'OK' | null> => raw.set(key, value, expiryMode, time),
    del: (key: string): Promise<number> => raw.del(key),
    incr: (key: string): Promise<number> => raw.incr(key),
    pexpire: (key: string, milliseconds: number): Promise<number> =>
      raw.pexpire(key, milliseconds),
    pttl: (key: string): Promise<number> => raw.pttl(key),
    quit: (): Promise<string> => raw.quit(),
    disconnect: (): void => raw.disconnect(),
    on: (event: string, listener: (...args: unknown[]) => void): unknown =>
      raw.on(event, listener),
  };
}

export function createRedisManager(options: CreateRedisManagerOptions): RedisManager {
  const log = options.logger ?? defaultLogger;
  const target = maskRedisTarget(options.redisUrl);

  const redisOptions: RedisOptions = {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    ...(options.redisUrl.startsWith('rediss://') ? { tls: {} } : {}),
    retryStrategy: (attempt: number): number | null => {
      // Bound automatic reconnect attempts to avoid flooding local Windows logs when Redis isn't installed
      if (attempt > 3) {
        return null;
      }
      return Math.min(attempt * 500, 2000);
    },
  };

  const client: RedisClientLike = options.clientFactory
    ? options.clientFactory(options.redisUrl, redisOptions)
    : wrapIoRedis(new Redis(options.redisUrl, redisOptions));

  let state: RedisConnectionState = 'idle';
  let lastConnectedAt: string | null = null;
  let lastError: string | null = null;
  let lastErrorAt: string | null = null;

  client.on('connect', () => {
    state = 'connecting';
  });

  client.on('ready', () => {
    state = 'ready';
    lastConnectedAt = new Date().toISOString();
    lastError = null;
    log.info({ target }, 'Redis connection ready');
  });

  client.on('reconnecting', () => {
    state = 'reconnecting';
  });

  client.on('close', () => {
    if (state !== 'error') {
      state = 'disconnected';
    }
  });

  client.on('end', () => {
    state = 'disconnected';
  });

  client.on('error', (err: unknown) => {
    const message = extractErrorMessage(err);
    state = 'error';
    lastError = message;
    lastErrorAt = new Date().toISOString();
    log.warn(
      { target, redisError: message },
      'Redis connection error — Redis features are unavailable until Redis is reachable',
    );
  });

  const getDiagnostics = (): RedisDiagnostics => ({
    available: state === 'ready',
    status: state,
    target,
    lastConnectedAt,
    lastError,
    lastErrorAt,
    diagnostic: buildDiagnosticHint(state, lastError),
  });

  const isReady = (): boolean => state === 'ready' && client.status === 'ready';

  const connect = async (): Promise<boolean> => {
    if (isReady()) {
      return true;
    }
    state = 'connecting';
    try {
      await client.connect();
      const pong = await client.ping();
      if (pong === 'PONG') {
        state = 'ready';
        lastConnectedAt = new Date().toISOString();
        lastError = null;
        return true;
      }
      state = 'error';
      lastError = `Unexpected PING response: ${pong}`;
      lastErrorAt = new Date().toISOString();
      return false;
    } catch (err: unknown) {
      const message = extractErrorMessage(err);
      state = 'error';
      lastError = message;
      lastErrorAt = new Date().toISOString();
      log.warn(
        { target, redisError: message, hint: buildDiagnosticHint(state, message) },
        'Initial Redis connection failed; continuing in degraded mode (Redis explicitly reported unavailable)',
      );
      return false;
    }
  };

  const checkHealth = async (timeoutMs = 1500): Promise<RedisHealthResult> => {
    if (!isReady()) {
      return {
        ...getDiagnostics(),
        available: false,
        latencyMs: null,
      };
    }

    const start = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      const pong = await Promise.race<string>([
        client.ping(),
        new Promise<string>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Redis PING timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);

      const latencyMs = Date.now() - start;
      if (pong !== 'PONG') {
        state = 'error';
        lastError = `Unexpected PING response: ${pong}`;
        lastErrorAt = new Date().toISOString();
        return {
          ...getDiagnostics(),
          available: false,
          latencyMs,
        };
      }

      return {
        ...getDiagnostics(),
        available: true,
        latencyMs,
      };
    } catch (err: unknown) {
      const message = extractErrorMessage(err);
      state = 'error';
      lastError = message;
      lastErrorAt = new Date().toISOString();
      return {
        ...getDiagnostics(),
        available: false,
        latencyMs: null,
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };

  const disconnect = async (): Promise<void> => {
    try {
      if (state === 'ready' || state === 'connecting') {
        await client.quit();
      } else {
        client.disconnect();
      }
    } catch {
      client.disconnect();
    } finally {
      state = 'disconnected';
    }
  };

  return {
    client,
    isReady,
    connect,
    disconnect,
    getDiagnostics,
    checkHealth,
  };
}
