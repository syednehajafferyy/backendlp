import { describe, expect, it } from 'vitest';
import { EnvValidationError, parseEnv } from '../../src/config/env';

const VALID_DEV_BASE: Record<string, string | undefined> = {
  NODE_ENV: 'development',
  PORT: '4000',
  DATABASE_URL: 'postgresql://postgres:localdev@127.0.0.1:5432/leadpulse?schema=public',
  REDIS_URL: 'redis://127.0.0.1:6379',
  JWT_ACCESS_SECRET: 'access_secret_at_least_32_characters_long_12345',
  JWT_REFRESH_SECRET: 'refresh_secret_at_least_32_characters_long_67890',
  CORS_ORIGINS: 'http://localhost:5173, http://127.0.0.1:5173',
  FRONTEND_URL: 'http://localhost:5173',
};

describe('parseEnv (Zod fail-fast environment validation)', () => {
  it('allows local development boot without optional external credentials', () => {
    const parsed = parseEnv(VALID_DEV_BASE);

    expect(parsed.NODE_ENV).toBe('development');
    expect(parsed.PORT).toBe(4000);
    expect(parsed.CORS_ORIGINS).toEqual([
      'http://localhost:5173',
      'http://127.0.0.1:5173',
    ]);
    expect(parsed.COOKIE_SECURE).toBe(false);
    expect(parsed.RATE_LIMIT_ENABLED).toBe(true);
    expect(parsed.integrations).toEqual({
      stripeCheckoutConfigured: false,
      stripeWebhookConfigured: false,
      smtpConfigured: false,
      pageSpeedConfigured: false,
      geminiConfigured: false,
    });
  });

  it('treats empty-string external credentials as unset in development', () => {
    const parsed = parseEnv({
      ...VALID_DEV_BASE,
      STRIPE_SECRET_KEY: '',
      STRIPE_WEBHOOK_SECRET: '   ',
      SMTP_HOST: '',
      SMTP_PORT: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      PAGESPEED_API_KEY: '',
      GEMINI_API_KEY: '   ',
    });

    expect(parsed.STRIPE_SECRET_KEY).toBeUndefined();
    expect(parsed.SMTP_PORT).toBeUndefined();
    expect(parsed.GEMINI_API_KEY).toBeUndefined();
    expect(parsed.GEMINI_MODEL).toBe('gemini-flash-lite-latest');
    expect(parsed.integrations.stripeCheckoutConfigured).toBe(false);
    expect(parsed.integrations.smtpConfigured).toBe(false);
    expect(parsed.integrations.pageSpeedConfigured).toBe(false);
    expect(parsed.integrations.geminiConfigured).toBe(false);
  });

  it('validates external credential formats when provided in development', () => {
    const parsed = parseEnv({
      ...VALID_DEV_BASE,
      STRIPE_SECRET_KEY: 'sk_test_1234567890',
      STRIPE_WEBHOOK_SECRET: 'whsec_1234567890',
      SMTP_HOST: 'smtp.ethereal.email',
      SMTP_PORT: '587',
      SMTP_USER: 'demo@ethereal.email',
      SMTP_PASS: 'secret-pass',
      PAGESPEED_API_KEY: 'AIzaTestKey123',
      GEMINI_API_KEY: 'gemini_test_key_placeholder',
      GEMINI_MODEL: 'gemini-flash-lite-latest',
    });

    expect(parsed.SMTP_PORT).toBe(587);
    expect(parsed.GEMINI_MODEL).toBe('gemini-flash-lite-latest');
    expect(parsed.integrations).toEqual({
      stripeCheckoutConfigured: true,
      stripeWebhookConfigured: true,
      smtpConfigured: true,
      pageSpeedConfigured: true,
      geminiConfigured: true,
    });
  });

  it('fails fast when required core variables are missing', () => {
    expect(() => parseEnv({})).toThrowError(EnvValidationError);

    try {
      parseEnv({});
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(EnvValidationError);
      if (err instanceof EnvValidationError) {
        const paths = err.issues.map((issue) => issue.path);
        expect(paths).toContain('DATABASE_URL');
        expect(paths).toContain('REDIS_URL');
        expect(paths).toContain('JWT_ACCESS_SECRET');
        expect(paths).toContain('JWT_REFRESH_SECRET');
        expect(paths).toContain('CORS_ORIGINS');
      }
    }
  });

  it('rejects weak or identical JWT access and refresh secrets', () => {
    expect(() =>
      parseEnv({
        ...VALID_DEV_BASE,
        JWT_ACCESS_SECRET: 'too-short',
      }),
    ).toThrowError(EnvValidationError);

    const sameSecret = 'identical_secret_value_at_least_32_characters_long';
    expect(() =>
      parseEnv({
        ...VALID_DEV_BASE,
        JWT_ACCESS_SECRET: sameSecret,
        JWT_REFRESH_SECRET: sameSecret,
      }),
    ).toThrowError(/must be different/i);
  });

  it('rejects wildcard or malformed CORS origins', () => {
    expect(() =>
      parseEnv({
        ...VALID_DEV_BASE,
        CORS_ORIGINS: '*',
      }),
    ).toThrowError(EnvValidationError);

    expect(() =>
      parseEnv({
        ...VALID_DEV_BASE,
        CORS_ORIGINS: 'http://localhost:5173/subpath',
      }),
    ).toThrowError(EnvValidationError);
  });

  it('rejects malformed Stripe keys and incomplete SMTP configuration', () => {
    expect(() =>
      parseEnv({
        ...VALID_DEV_BASE,
        STRIPE_SECRET_KEY: 'invalid_key',
      }),
    ).toThrowError(EnvValidationError);

    expect(() =>
      parseEnv({
        ...VALID_DEV_BASE,
        SMTP_HOST: 'smtp.ethereal.email',
      }),
    ).toThrowError(EnvValidationError);
  });

  it('enforces all external credentials and secure cookies in production', () => {
    expect(() =>
      parseEnv({
        ...VALID_DEV_BASE,
        NODE_ENV: 'production',
      }),
    ).toThrowError(EnvValidationError);

    const prod = parseEnv({
      ...VALID_DEV_BASE,
      NODE_ENV: 'production',
      STRIPE_SECRET_KEY: 'sk_live_prod123',
      STRIPE_WEBHOOK_SECRET: 'whsec_prod123',
      SMTP_HOST: 'smtp.resend.com',
      SMTP_PORT: '465',
      SMTP_USER: 'resend',
      SMTP_PASS: 're_prod_secret',
      GEMINI_API_KEY: 'gemini_prod_key_placeholder',
    });

    expect(prod.COOKIE_SECURE).toBe(true);
    expect(prod.integrations.stripeWebhookConfigured).toBe(true);
    expect(prod.integrations.geminiConfigured).toBe(true);
    expect(prod.integrations.pageSpeedConfigured).toBe(false);
  });

  it('validates optional Stage 2 browser rendering env vars cleanly', () => {
    const withCloudflare = parseEnv({
      ...VALID_DEV_BASE,
      CLOUDFLARE_ACCOUNT_ID: 'cf-acct-123',
      CLOUDFLARE_API_TOKEN: 'cf-token-placeholder',
      BROWSER_RENDER_TIMEOUT_MS: '12000',
    });
    expect(withCloudflare.BROWSER_RENDER_ENABLED).toBe(true);
    expect(withCloudflare.BROWSER_RENDER_TIMEOUT_MS).toBe(12_000);
    expect(withCloudflare.CLOUDFLARE_ACCOUNT_ID).toBe('cf-acct-123');

    // Half-configured Cloudflare credentials fail fast
    expect(() =>
      parseEnv({
        ...VALID_DEV_BASE,
        CLOUDFLARE_ACCOUNT_ID: 'cf-acct-123',
      }),
    ).toThrowError(EnvValidationError);

    // Invalid WebSocket scheme fails fast
    expect(() =>
      parseEnv({
        ...VALID_DEV_BASE,
        BROWSER_WS_ENDPOINT: 'https://not-a-websocket.example',
      }),
    ).toThrowError(EnvValidationError);
  });
});

