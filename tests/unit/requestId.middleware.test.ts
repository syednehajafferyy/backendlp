import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { requestIdMiddleware } from '../../src/middlewares/requestId.middleware';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildApp(): express.Express {
  const app = express();
  app.use(requestIdMiddleware);
  app.get('/ping', (req, res) => {
    res.json({ requestId: req.requestId });
  });
  return app;
}

describe('requestIdMiddleware', () => {
  it('generates a UUID when X-Request-Id header is absent and mirrors it in response', async () => {
    const res = await request(buildApp()).get('/ping');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toMatch(UUID_REGEX);
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
  });

  it('preserves a valid caller-supplied X-Request-Id', async () => {
    const customId = 'client-trace_2026-0001';
    const res = await request(buildApp())
      .get('/ping')
      .set('X-Request-Id', customId);

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe(customId);
    expect(res.body.requestId).toBe(customId);
  });

  it('replaces unsafe or too-short X-Request-Id headers with a generated UUID', async () => {
    const res = await request(buildApp())
      .get('/ping')
      .set('X-Request-Id', '<script>alert(1)</script>');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toMatch(UUID_REGEX);
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
  });
});

