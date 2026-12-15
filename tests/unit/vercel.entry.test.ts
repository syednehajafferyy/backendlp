import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import handler from '../../api/index';
import * as appModule from '../../src/app';
import { EnvValidationError, parseEnv, resetEnvCacheForTesting } from '../../src/config/env';
import { disconnectPrisma } from '../../src/config/prisma';
import { resetRuntimeCacheForTesting } from '../../src/runtime';

const ORIGINAL_ENV = { ...process.env };

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, ORIGINAL_ENV);
}

describe('Vercel Serverless Entry Point & Cross-Origin Cookie Config', () => {
  afterEach(async () => {
    resetRuntimeCacheForTesting();
    resetEnvCacheForTesting();
    await disconnectPrisma();
    restoreEnv();
  });

  it('configures vercel.json with framework: null so only api/index.ts is registered as a serverless function', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const vercelConfig = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'vercel.json'), 'utf8'),
    ) as {
      framework: unknown;
      buildCommand?: string;
      outputDirectory?: string;
      functions?: Record<string, unknown>;
      rewrites?: Array<{ source: string; destination: string }>;
    };

    expect(vercelConfig.framework).toBeNull();
    expect(vercelConfig.buildCommand).toBe('npm run build');
    expect(vercelConfig.outputDirectory).toBe('public');
    expect(Object.keys(vercelConfig.functions ?? {})).toEqual(['api/index.ts']);
    expect(vercelConfig.rewrites).toEqual([
      { source: '/(.*)', destination: '/api/index' },
    ]);

    const apiFiles = fs.readdirSync(path.join(repoRoot, 'api'));
    expect(apiFiles).toEqual(['index.ts']);
    expect(typeof handler).toBe('function');
    expect('default' in appModule).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, 'public'))).toBe(true);
  });

  it('validates COOKIE_SAME_SITE=none requires COOKIE_SECURE=true', () => {
    const base = {
      NODE_ENV: 'development',
      PORT: '4000',
      DATABASE_URL: 'postgresql://postgres:localdev@127.0.0.1:5432/leadpulse?schema=public',
      REDIS_URL: 'redis://127.0.0.1:6379',
      JWT_ACCESS_SECRET: 'access_secret_at_least_32_characters_long_12345',
      JWT_REFRESH_SECRET: 'refresh_secret_at_least_32_characters_long_67890',
      CORS_ORIGINS: 'https://frontendlp.vercel.app',
      FRONTEND_URL: 'https://frontendlp.vercel.app',
    };

    expect(() =>
      parseEnv({
        ...base,
        COOKIE_SECURE: 'false',
        COOKIE_SAME_SITE: 'none',
      }),
    ).toThrowError(EnvValidationError);

    const crossOriginProd = parseEnv({
      ...base,
      COOKIE_SECURE: 'true',
      COOKIE_SAME_SITE: 'none',
      API_PUBLIC_URL: 'https://backendlp.vercel.app',
    });

    expect(crossOriginProd.COOKIE_SECURE).toBe(true);
    expect(crossOriginProd.COOKIE_SAME_SITE).toBe('none');
    expect(crossOriginProd.API_PUBLIC_URL).toBe('https://backendlp.vercel.app');
  });

  it('routes /health, /api/docs.json, and raw-body Stripe webhooks cleanly through api/index.ts', async () => {
    process.env.NODE_ENV = 'test';
    process.env.PORT = '4000';
    process.env.DATABASE_URL =
      'postgresql://postgres:localdev@127.0.0.1:5432/leadpulse_test?schema=public';
    // Point to an unused local port so this unit test never depends on a live Redis server
    process.env.REDIS_URL = 'redis://127.0.0.1:16399';
    process.env.JWT_ACCESS_SECRET = 'access_secret_at_least_32_characters_long_12345';
    process.env.JWT_REFRESH_SECRET = 'refresh_secret_at_least_32_characters_long_67890';
    process.env.CORS_ORIGINS = 'https://frontendlp.vercel.app';
    process.env.FRONTEND_URL = 'https://frontendlp.vercel.app';
    process.env.API_PUBLIC_URL = 'https://backendlp.vercel.app';
    process.env.STRIPE_SECRET_KEY = 'sk_test_vercel_unit_mock';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_vercel_unit_mock';
    process.env.RATE_LIMIT_ENABLED = 'false';

    const server = http.createServer((req, res) => {
      void handler(req, res);
    });

    try {
      const healthRes = await request(server).get('/health');
      expect(healthRes.status).toBe(200);
      expect(healthRes.body.success).toBe(true);
      expect(healthRes.body.data.redis.available).toBe(false);
      expect(healthRes.body.data.status).toBe('degraded');

      const docsRes = await request(server).get('/api/docs.json');
      expect(docsRes.status).toBe(200);
      expect(docsRes.body.openapi).toBe('3.0.3');
      expect(docsRes.body.servers[0].url).toBe('https://backendlp.vercel.app');

      // Raw-body Stripe webhook MUST receive raw Buffer and reject invalid signature with 400
      const webhookRes = await request(server)
        .post('/api/v1/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', 't=12345,v1=invalid_signature')
        .send(JSON.stringify({ id: 'evt_test_1', type: 'checkout.session.completed' }));

      expect(webhookRes.status).toBe(400);
      expect(webhookRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');
    } finally {
      server.close();
    }
  });
});
