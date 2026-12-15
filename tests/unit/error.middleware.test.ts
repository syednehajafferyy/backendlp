import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createErrorMiddleware,
  notFoundMiddleware,
} from '../../src/middlewares/error.middleware';
import { requestIdMiddleware } from '../../src/middlewares/requestId.middleware';
import { ApiError } from '../../src/utils/ApiError';
import { createLogger } from '../../src/utils/logger';

function buildTestApp(isProduction = false): express.Express {
  const app = express();
  const silentLogger = createLogger({ level: 'silent' });

  app.use(requestIdMiddleware);

  app.get('/api-error', (_req, _res, next) => {
    next(ApiError.forbidden('Admins only', 'ROLE_FORBIDDEN'));
  });

  app.get('/zod-error', (_req, _res, next) => {
    const schema = z.object({ email: z.string().email() });
    const parsed = schema.safeParse({ email: 'not-an-email' });
    if (!parsed.success) {
      next(parsed.error);
    }
  });

  app.get('/jwt-expired', (_req, _res, next) => {
    const err = new Error('jwt expired');
    err.name = 'TokenExpiredError';
    next(err);
  });

  app.get('/jwt-invalid', (_req, _res, next) => {
    const err = new Error('invalid signature');
    err.name = 'JsonWebTokenError';
    next(err);
  });

  app.get('/prisma-p2002', (_req, _res, next) => {
    const err = Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
      meta: { target: ['email'] },
    });
    next(err);
  });

  app.get('/prisma-p2025', (_req, _res, next) => {
    const err = Object.assign(new Error('Record not found'), {
      code: 'P2025',
    });
    next(err);
  });

  app.get('/prisma-p2003', (_req, _res, next) => {
    const err = Object.assign(new Error('Foreign key failed'), {
      code: 'P2003',
    });
    next(err);
  });

  app.get('/bad-gateway', (_req, _res, next) => {
    next(ApiError.badGateway('PageSpeed upstream failed'));
  });

  app.get('/unexpected', (_req, _res, next) => {
    next(new Error('Sensitive internal DB failure message'));
  });

  app.use(notFoundMiddleware);
  app.use(createErrorMiddleware({ logger: silentLogger, isProduction }));
  return app;
}

describe('Centralized error middleware', () => {
  it('formats ApiError with exact HTTP status, code, and requestId', async () => {
    const res = await request(buildTestApp())
      .get('/api-error')
      .set('X-Request-Id', 'req-api-err-001');

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      success: false,
      error: {
        code: 'ROLE_FORBIDDEN',
        message: 'Admins only',
      },
      requestId: 'req-api-err-001',
    });
  });

  it('maps ZodError to 422 VALIDATION_ERROR with field details', async () => {
    const res = await request(buildTestApp()).get('/zod-error');

    expect(res.status).toBe(422);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details).toEqual([
      { path: 'email', message: 'Invalid email' },
    ]);
    expect(typeof res.body.requestId).toBe('string');
  });

  it('maps JWT errors to 401 TOKEN_EXPIRED and INVALID_TOKEN', async () => {
    const expiredRes = await request(buildTestApp()).get('/jwt-expired');
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe('TOKEN_EXPIRED');

    const invalidRes = await request(buildTestApp()).get('/jwt-invalid');
    expect(invalidRes.status).toBe(401);
    expect(invalidRes.body.error.code).toBe('INVALID_TOKEN');
  });

  it('maps Prisma P2002 (409), P2025 (404), and P2003 (400)', async () => {
    const p2002 = await request(buildTestApp()).get('/prisma-p2002');
    expect(p2002.status).toBe(409);
    expect(p2002.body.error.code).toBe('CONFLICT');
    expect(p2002.body.error.details).toEqual([
      { path: 'email', message: 'Already exists' },
    ]);

    const p2025 = await request(buildTestApp()).get('/prisma-p2025');
    expect(p2025.status).toBe(404);
    expect(p2025.body.error.code).toBe('NOT_FOUND');

    const p2003 = await request(buildTestApp()).get('/prisma-p2003');
    expect(p2003.status).toBe(400);
    expect(p2003.body.error.code).toBe('FOREIGN_KEY_CONSTRAINT');
  });

  it('maps 502 upstream failures and unknown routes (404)', async () => {
    const upstream = await request(buildTestApp()).get('/bad-gateway');
    expect(upstream.status).toBe(502);
    expect(upstream.body.error.code).toBe('UPSTREAM_API_ERROR');

    const missing = await request(buildTestApp()).get('/does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('ROUTE_NOT_FOUND');
  });

  it('masks internal error details in production while surfacing them in dev', async () => {
    const prodRes = await request(buildTestApp(true)).get('/unexpected');
    expect(prodRes.status).toBe(500);
    expect(prodRes.body.error.code).toBe('INTERNAL_SERVER_ERROR');
    expect(prodRes.body.error.message).not.toContain('Sensitive internal DB');

    const devRes = await request(buildTestApp(false)).get('/unexpected');
    expect(devRes.status).toBe(500);
    expect(devRes.body.error.message).toContain('Sensitive internal DB');
  });
});

