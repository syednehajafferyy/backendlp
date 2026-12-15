import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createErrorMiddleware } from '../../src/middlewares/error.middleware';
import { requestIdMiddleware } from '../../src/middlewares/requestId.middleware';
import { validate } from '../../src/middlewares/validate.middleware';
import { createLogger } from '../../src/utils/logger';

function buildApp(): express.Express {
  const app = express();
  const silentLogger = createLogger({ level: 'silent' });

  app.use(requestIdMiddleware);
  app.use(express.json());

  const paramsSchema = z.object({
    id: z.string().uuid(),
  });

  const querySchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(10),
  });

  const bodySchema = z
    .object({
      companyName: z.string().trim().min(2),
      domain: z.string().trim().min(3),
    })
    .strict();

  app.post(
    '/leads/:id',
    validate({ params: paramsSchema, query: querySchema, body: bodySchema }),
    (req, res) => {
      res.status(200).json({
        success: true,
        validated: req.validated,
        body: req.body,
      });
    },
  );

  app.use(createErrorMiddleware({ logger: silentLogger, isProduction: false }));
  return app;
}

describe('validate middleware (Zod params/query/body)', () => {
  const validUuid = '550e8400-e29b-41d4-a716-446655440000';

  it('parses, coerces, and attaches valid params, query, and body', async () => {
    const res = await request(buildApp())
      .post(`/leads/${validUuid}?page=2&limit=25`)
      .send({ companyName: '  Acme Corp  ', domain: 'acme.com' });

    expect(res.status).toBe(200);
    expect(res.body.validated).toEqual({
      params: { id: validUuid },
      query: { page: 2, limit: 25 },
      body: { companyName: 'Acme Corp', domain: 'acme.com' },
    });
    expect(res.body.body).toEqual({
      companyName: 'Acme Corp',
      domain: 'acme.com',
    });
  });

  it('aggregates errors across params, query, and body into 422 VALIDATION_ERROR', async () => {
    const res = await request(buildApp())
      .post('/leads/not-a-uuid?page=0&limit=500')
      .send({ companyName: 'A', domain: 'ok.com', role: 'ADMIN' });

    expect(res.status).toBe(422);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    const paths = (res.body.error.details as Array<{ path: string }>).map((d) => d.path);
    expect(paths).toContain('params.id');
    expect(paths).toContain('query.page');
    expect(paths).toContain('query.limit');
    expect(paths).toContain('body.companyName');
    expect(paths).toContain('body');
  });
});

