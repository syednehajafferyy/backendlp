import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  createRedisManager,
  type RedisClientLike,
} from '../../src/config/redis';
import { createLogger } from '../../src/utils/logger';

function createMockRedisClient(params: {
  initialStatus?: string;
  connectShouldFail?: Error;
  pingResponse?: string;
  pingShouldFail?: Error;
}): { client: RedisClientLike; emitter: EventEmitter; setStatus: (next: string) => void } {
  const emitter = new EventEmitter();
  let currentStatus = params.initialStatus ?? 'wait';

  const client: RedisClientLike = {
    get status(): string {
      return currentStatus;
    },
    connect: vi.fn(async () => {
      if (params.connectShouldFail) {
        currentStatus = 'end';
        emitter.emit('error', params.connectShouldFail);
        throw params.connectShouldFail;
      }
      currentStatus = 'ready';
      emitter.emit('ready');
    }),
    ping: vi.fn(async () => {
      if (params.pingShouldFail) {
        throw params.pingShouldFail;
      }
      return params.pingResponse ?? 'PONG';
    }),
    get: vi.fn(async () => null),
    set: vi.fn(async () => 'OK' as const),
    del: vi.fn(async () => 0),
    incr: vi.fn(async () => 1),
    pexpire: vi.fn(async () => 1),
    pttl: vi.fn(async () => 1000),
    quit: vi.fn(async () => {
      currentStatus = 'end';
      return 'OK';
    }),
    disconnect: vi.fn(() => {
      currentStatus = 'end';
    }),
    on: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
      return emitter;
    },
  };

  return {
    client,
    emitter,
    setStatus: (next: string) => {
      currentStatus = next;
    },
  };
}

describe('RedisManager diagnostics and explicit failure handling', () => {
  const silentLogger = createLogger({ level: 'silent' });

  it('never reports Redis as operational before connecting (idle state)', async () => {
    const mock = createMockRedisClient({});
    const manager = createRedisManager({
      redisUrl: 'redis://127.0.0.1:6379',
      logger: silentLogger,
      clientFactory: () => mock.client,
    });

    expect(manager.isReady()).toBe(false);
    const health = await manager.checkHealth();
    expect(health.available).toBe(false);
    expect(health.status).toBe('idle');
    expect(health.latencyMs).toBeNull();
  });

  it('handles ECONNREFUSED cleanly with clear Windows diagnostic hints', async () => {
    const connRefused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
      code: 'ECONNREFUSED',
    });
    const mock = createMockRedisClient({ connectShouldFail: connRefused });
    const manager = createRedisManager({
      redisUrl: 'redis://127.0.0.1:6379',
      logger: silentLogger,
      clientFactory: () => mock.client,
    });

    const connected = await manager.connect();
    expect(connected).toBe(false);
    expect(manager.isReady()).toBe(false);

    const health = await manager.checkHealth();
    expect(health.available).toBe(false);
    expect(health.status).toBe('error');
    expect(health.lastError).toContain('ECONNREFUSED');
    expect(health.diagnostic).toContain('Memurai');
    expect(health.target).toBe('redis://127.0.0.1:6379');
  });

  it('masks credentials from Redis target diagnostics', () => {
    const mock = createMockRedisClient({});
    const manager = createRedisManager({
      redisUrl: 'redis://default:super-secret-password@127.0.0.1:6379',
      logger: silentLogger,
      clientFactory: () => mock.client,
    });

    const diagnostics = manager.getDiagnostics();
    expect(diagnostics.target).toBe('redis://127.0.0.1:6379');
    expect(diagnostics.target).not.toContain('super-secret-password');
  });

  it('reports available=true only when connected and live PING returns PONG', async () => {
    const mock = createMockRedisClient({ pingResponse: 'PONG' });
    const manager = createRedisManager({
      redisUrl: 'redis://127.0.0.1:6379',
      logger: silentLogger,
      clientFactory: () => mock.client,
    });

    const connected = await manager.connect();
    expect(connected).toBe(true);
    expect(manager.isReady()).toBe(true);

    const health = await manager.checkHealth();
    expect(health.available).toBe(true);
    expect(health.status).toBe('ready');
    expect(typeof health.latencyMs).toBe('number');
  });

  it('transitions to available=false when live PING fails after earlier ready state', async () => {
    const mock = createMockRedisClient({});
    const manager = createRedisManager({
      redisUrl: 'redis://127.0.0.1:6379',
      logger: silentLogger,
      clientFactory: () => mock.client,
    });

    await manager.connect();
    expect(manager.isReady()).toBe(true);

    vi.mocked(mock.client.ping).mockRejectedValueOnce(new Error('Connection is closed'));
    const health = await manager.checkHealth();
    expect(health.available).toBe(false);
    expect(health.status).toBe('error');
    expect(health.lastError).toContain('Connection is closed');
  });
});

