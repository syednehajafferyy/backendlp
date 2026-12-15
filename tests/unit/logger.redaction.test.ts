import { PassThrough } from 'node:stream';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { requestIdMiddleware } from '../../src/middlewares/requestId.middleware';
import { createHttpLoggerMiddleware, createLogger } from '../../src/utils/logger';

describe('Structured Pino logger with secret redaction', () => {
  it('redacts passwords, tokens, authorization headers, and cookies in JSON logs', () => {
    const outputChunks: string[] = [];
    const stream = new PassThrough();
    stream.on('data', (chunk: Buffer) => {
      outputChunks.push(chunk.toString('utf8'));
    });

    const testLogger = createLogger({ level: 'info', destination: stream });

    testLogger.info(
      {
        requestId: 'req-log-test-1234',
        password: 'PlaintextPassword!1',
        passwordHash: '$2a$12$secretHashValue',
        accessToken: 'eyJhbGciOiJIUzI1NiJ9.access',
        refreshToken: 'eyJhbGciOiJIUzI1NiJ9.refresh',
        req: {
          headers: {
            authorization: 'Bearer super-secret-jwt',
            cookie: 'lp_refresh_token=super-secret-cookie',
            host: 'localhost:4000',
          },
        },
        res: {
          headers: {
            'set-cookie': 'lp_refresh_token=rotated-secret; HttpOnly',
          },
        },
        nested: {
          token: 'nested-secret-token',
          smtpPass: 'smtp-secret-pass',
        },
      },
      'Sensitive test log entry',
    );

    const rawOutput = outputChunks.join('');
    expect(rawOutput).not.toContain('PlaintextPassword!1');
    expect(rawOutput).not.toContain('$2a$12$secretHashValue');
    expect(rawOutput).not.toContain('super-secret-jwt');
    expect(rawOutput).not.toContain('super-secret-cookie');
    expect(rawOutput).not.toContain('rotated-secret');
    expect(rawOutput).not.toContain('nested-secret-token');
    expect(rawOutput).not.toContain('smtp-secret-pass');

    const parsed = JSON.parse(rawOutput.trim()) as {
      requestId: string;
      password: string;
      passwordHash: string;
      accessToken: string;
      refreshToken: string;
      req: { headers: { authorization: string; cookie: string; host: string } };
      res: { headers: { 'set-cookie': string } };
      nested: { token: string; smtpPass: string };
    };

    expect(parsed.requestId).toBe('req-log-test-1234');
    expect(parsed.password).toBe('[REDACTED]');
    expect(parsed.passwordHash).toBe('[REDACTED]');
    expect(parsed.accessToken).toBe('[REDACTED]');
    expect(parsed.refreshToken).toBe('[REDACTED]');
    expect(parsed.req.headers.authorization).toBe('[REDACTED]');
    expect(parsed.req.headers.cookie).toBe('[REDACTED]');
    expect(parsed.req.headers.host).toBe('localhost:4000');
    expect(parsed.res.headers['set-cookie']).toBe('[REDACTED]');
    expect(parsed.nested.token).toBe('[REDACTED]');
    expect(parsed.nested.smtpPass).toBe('[REDACTED]');
  });

  it('logs live Express HTTP requests/responses with requestId and redacts auth/cookie/set-cookie headers', async () => {
    const outputChunks: string[] = [];
    const stream = new PassThrough();
    stream.on('data', (chunk: Buffer) => {
      outputChunks.push(chunk.toString('utf8'));
    });

    const infoLogger = createLogger({ level: 'info', destination: stream });
    const app = express();
    app.use(requestIdMiddleware);
    app.use(createHttpLoggerMiddleware(infoLogger));
    app.get('/ping', (_req, res) => {
      res.setHeader('Set-Cookie', 'lp_refresh_token=live-cookie-secret; HttpOnly; SameSite=Strict');
      res.status(200).json({ ok: true });
    });

    const res = await request(app)
      .get('/ping')
      .set('X-Request-Id', 'req-http-live-9876')
      .set('Authorization', 'Bearer live-bearer-secret')
      .set('Cookie', 'lp_refresh_token=incoming-cookie-secret');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe('req-http-live-9876');

    const rawOutput = outputChunks.join('');
    expect(rawOutput).toContain('req-http-live-9876');
    expect(rawOutput).not.toContain('live-bearer-secret');
    expect(rawOutput).not.toContain('incoming-cookie-secret');
    expect(rawOutput).not.toContain('live-cookie-secret');
    expect(rawOutput).toContain('[REDACTED]');
  });
});

