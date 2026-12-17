import { z } from 'zod';

const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
};

const optionalNonEmptyString = z.preprocess(
  emptyToUndefined,
  z.string().trim().min(1).optional(),
);

const booleanFromEnv = (defaultValue: boolean) =>
  z.preprocess(
    (value: unknown) => {
      if (value === undefined || value === '') return undefined;
      if (typeof value === 'boolean') return value;
      if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === 'true' || normalized === '1') return true;
        if (normalized === 'false' || normalized === '0') return false;
      }
      return value;
    },
    z.boolean().default(defaultValue),
  );

const parseCorsOrigins = (raw: string): string[] => {
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
};

const isValidHttpOrigin = (origin: string): boolean => {
  if (origin === '*') return false;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.origin === origin
    );
  } catch {
    return false;
  }
};

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .optional(),

    // Core infrastructure (always required)
    DATABASE_URL: z
      .string()
      .trim()
      .min(1, 'DATABASE_URL is required')
      .refine(
        (val) => val.startsWith('postgresql://') || val.startsWith('postgres://'),
        'DATABASE_URL must be a valid PostgreSQL connection string (postgresql://...)',
      ),
    REDIS_URL: z
      .string()
      .trim()
      .min(1, 'REDIS_URL is required')
      .refine(
        (val) => val.startsWith('redis://') || val.startsWith('rediss://'),
        'REDIS_URL must be a valid Redis URL (redis://... or rediss://...)',
      ),

    // JWT secrets (always required)
    JWT_ACCESS_SECRET: z
      .string()
      .min(32, 'JWT_ACCESS_SECRET must be at least 32 characters long'),
    JWT_REFRESH_SECRET: z
      .string()
      .min(32, 'JWT_REFRESH_SECRET must be at least 32 characters long'),

    // CORS & frontend origin (always required)
    CORS_ORIGINS: z
      .string()
      .trim()
      .min(1, 'CORS_ORIGINS is required')
      .transform(parseCorsOrigins)
      .refine(
        (origins) => origins.length > 0,
        'CORS_ORIGINS must contain at least one explicit origin',
      )
      .refine(
        (origins) => origins.every(isValidHttpOrigin),
        'CORS_ORIGINS must contain only valid http(s) origins (no wildcards or paths)',
      ),
    FRONTEND_URL: z
      .string()
      .trim()
      .url('FRONTEND_URL must be a valid URL')
      .default('http://localhost:5173'),
    API_PUBLIC_URL: z.preprocess(
      emptyToUndefined,
      z.string().trim().url('API_PUBLIC_URL must be a valid URL').optional(),
    ),

    // Security & runtime flags
    COOKIE_SECURE: z.preprocess(
      (value: unknown) => {
        if (value === undefined || value === '') return undefined;
        if (typeof value === 'boolean') return value;
        if (typeof value === 'string') {
          const normalized = value.trim().toLowerCase();
          if (normalized === 'true' || normalized === '1') return true;
          if (normalized === 'false' || normalized === '0') return false;
        }
        return value;
      },
      z.boolean().optional(),
    ),
    COOKIE_SAME_SITE: z.preprocess(
      (value: unknown) => {
        if (value === undefined || value === '') return undefined;
        if (typeof value === 'string') return value.trim().toLowerCase();
        return value;
      },
      z.enum(['strict', 'lax', 'none']).optional(),
    ),
    RATE_LIMIT_ENABLED: booleanFromEnv(true),

    // External integrations: optional in development/test, required in production
    STRIPE_SECRET_KEY: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .refine(
          (val) => val.startsWith('sk_test_') || val.startsWith('sk_live_'),
          'STRIPE_SECRET_KEY must start with sk_test_ or sk_live_',
        )
        .optional(),
    ),
    STRIPE_WEBHOOK_SECRET: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .refine(
          (val) => val.startsWith('whsec_'),
          'STRIPE_WEBHOOK_SECRET must start with whsec_',
        )
        .optional(),
    ),

    SMTP_HOST: optionalNonEmptyString,
    SMTP_PORT: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(65535).optional(),
    ),
    SMTP_USER: optionalNonEmptyString,
    SMTP_PASS: optionalNonEmptyString,
    SMTP_FROM: z
      .string()
      .trim()
      .min(1)
      .default('LeadPulse Audits <audits@leadpulse.local>'),

    PAGESPEED_API_KEY: optionalNonEmptyString,
    GEMINI_API_KEY: optionalNonEmptyString,
    GEMINI_MODEL: z
      .string()
      .trim()
      .min(1)
      .regex(/^[a-zA-Z0-9._-]+$/, 'GEMINI_MODEL must contain only valid model identifier characters')
      .default('gemini-flash-lite-latest'),

    // Optional Stage 2 browser-rendering fallback for JS-rendered SPAs
    BROWSER_RENDER_ENABLED: booleanFromEnv(true),
    BROWSER_RENDER_TIMEOUT_MS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(3_000).max(25_000).default(10_000),
    ),
    BROWSER_WS_ENDPOINT: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .refine(
          (val) => val.startsWith('ws://') || val.startsWith('wss://'),
          'BROWSER_WS_ENDPOINT must be a valid WebSocket URL (ws://... or wss://...)',
        )
        .optional(),
    ),
    CLOUDFLARE_ACCOUNT_ID: optionalNonEmptyString,
    CLOUDFLARE_API_TOKEN: optionalNonEmptyString,
    PLAYWRIGHT_EXECUTABLE_PATH: optionalNonEmptyString,
  })
  .superRefine((data, ctx) => {
    if (data.JWT_ACCESS_SECRET === data.JWT_REFRESH_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_REFRESH_SECRET'],
        message: 'JWT_REFRESH_SECRET must be different from JWT_ACCESS_SECRET',
      });
    }

    const effectiveCookieSecure = data.COOKIE_SECURE ?? data.NODE_ENV === 'production';
    if (data.COOKIE_SAME_SITE === 'none' && !effectiveCookieSecure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['COOKIE_SAME_SITE'],
        message: 'COOKIE_SAME_SITE=none requires COOKIE_SECURE=true',
      });
    }

    // If any SMTP field is provided, require the complete SMTP group
    const smtpFields = [data.SMTP_HOST, data.SMTP_PORT, data.SMTP_USER, data.SMTP_PASS];
    const providedSmtpCount = smtpFields.filter((v) => v !== undefined).length;
    if (providedSmtpCount > 0 && providedSmtpCount < smtpFields.length) {
      if (!data.SMTP_HOST) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SMTP_HOST'],
          message: 'SMTP_HOST is required when other SMTP settings are configured',
        });
      }
      if (!data.SMTP_PORT) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SMTP_PORT'],
          message: 'SMTP_PORT is required when other SMTP settings are configured',
        });
      }
      if (!data.SMTP_USER) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SMTP_USER'],
          message: 'SMTP_USER is required when other SMTP settings are configured',
        });
      }
      if (!data.SMTP_PASS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SMTP_PASS'],
          message: 'SMTP_PASS is required when other SMTP settings are configured',
        });
      }
    }

    // If either Cloudflare Browser Rendering field is provided, require both
    if (Boolean(data.CLOUDFLARE_ACCOUNT_ID) !== Boolean(data.CLOUDFLARE_API_TOKEN)) {
      if (!data.CLOUDFLARE_ACCOUNT_ID) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CLOUDFLARE_ACCOUNT_ID'],
          message: 'CLOUDFLARE_ACCOUNT_ID is required when CLOUDFLARE_API_TOKEN is set',
        });
      }
      if (!data.CLOUDFLARE_API_TOKEN) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CLOUDFLARE_API_TOKEN'],
          message: 'CLOUDFLARE_API_TOKEN is required when CLOUDFLARE_ACCOUNT_ID is set',
        });
      }
    }

    // Production enforces all required external integration credentials strictly
    if (data.NODE_ENV === 'production') {
      const requiredProdFields: Array<{
        key:
          | 'STRIPE_SECRET_KEY'
          | 'STRIPE_WEBHOOK_SECRET'
          | 'SMTP_HOST'
          | 'SMTP_PORT'
          | 'SMTP_USER'
          | 'SMTP_PASS'
          | 'GEMINI_API_KEY';
        value: unknown;
      }> = [
        { key: 'STRIPE_SECRET_KEY', value: data.STRIPE_SECRET_KEY },
        { key: 'STRIPE_WEBHOOK_SECRET', value: data.STRIPE_WEBHOOK_SECRET },
        { key: 'SMTP_HOST', value: data.SMTP_HOST },
        { key: 'SMTP_PORT', value: data.SMTP_PORT },
        { key: 'SMTP_USER', value: data.SMTP_USER },
        { key: 'SMTP_PASS', value: data.SMTP_PASS },
        { key: 'GEMINI_API_KEY', value: data.GEMINI_API_KEY },
      ];

      for (const field of requiredProdFields) {
        if (field.value === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field.key],
            message: `${field.key} is required in production`,
          });
        }
      }
    }
  });

export interface IntegrationReadiness {
  readonly stripeCheckoutConfigured: boolean;
  readonly stripeWebhookConfigured: boolean;
  readonly smtpConfigured: boolean;
  readonly pageSpeedConfigured: boolean;
  readonly geminiConfigured: boolean;
}

export type ParsedEnv = z.infer<typeof envSchema>;

export interface AppEnv
  extends Omit<ParsedEnv, 'COOKIE_SECURE' | 'COOKIE_SAME_SITE' | 'LOG_LEVEL'> {
  readonly COOKIE_SECURE: boolean;
  readonly COOKIE_SAME_SITE: 'strict' | 'lax' | 'none';
  readonly LOG_LEVEL: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  readonly integrations: IntegrationReadiness;
}

export class EnvValidationError extends Error {
  public readonly issues: ReadonlyArray<{ path: string; message: string }>;

  constructor(issues: ReadonlyArray<{ path: string; message: string }>) {
    const formatted = issues.map((issue) => `  - ${issue.path}: ${issue.message}`).join('\n');
    super(`Environment configuration validation failed:\n${formatted}`);
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

export function parseEnv(rawEnv: Record<string, string | undefined>): AppEnv {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join('.') : 'env',
      message: issue.message,
    }));
    throw new EnvValidationError(issues);
  }

  const parsed = result.data;
  const cookieSecure = parsed.COOKIE_SECURE ?? parsed.NODE_ENV === 'production';
  const cookieSameSite = parsed.COOKIE_SAME_SITE ?? 'strict';
  const defaultLogLevel = parsed.NODE_ENV === 'test' ? 'silent' : 'info';

  return {
    ...parsed,
    COOKIE_SECURE: cookieSecure,
    COOKIE_SAME_SITE: cookieSameSite,
    LOG_LEVEL: parsed.LOG_LEVEL ?? defaultLogLevel,
    integrations: {
      stripeCheckoutConfigured: Boolean(parsed.STRIPE_SECRET_KEY),
      stripeWebhookConfigured: Boolean(
        parsed.STRIPE_SECRET_KEY && parsed.STRIPE_WEBHOOK_SECRET,
      ),
      smtpConfigured: Boolean(
        parsed.SMTP_HOST && parsed.SMTP_PORT && parsed.SMTP_USER && parsed.SMTP_PASS,
      ),
      pageSpeedConfigured: Boolean(parsed.PAGESPEED_API_KEY),
      geminiConfigured: Boolean(parsed.GEMINI_API_KEY),
    },
  };
}

let cachedEnv: AppEnv | null = null;

export function loadEnv(rawEnv: Record<string, string | undefined> = process.env): AppEnv {
  cachedEnv = parseEnv(rawEnv);
  return cachedEnv;
}

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = parseEnv(process.env);
  }
  return cachedEnv;
}

export function resetEnvCacheForTesting(): void {
  cachedEnv = null;
}

