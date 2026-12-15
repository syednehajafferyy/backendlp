import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../src/config/env';
import type { ModelsRegistry } from '../../src/models';
import {
  CREDIT_PACK_CATALOG,
  billingPaginationQuerySchema,
  createCheckoutBodySchema,
  quotaOverrideBodySchema,
} from '../../src/schemas/billing.schema';
import { createBillingService } from '../../src/services/billing.service';
import type { AuthenticatedUser } from '../../src/types/express';
import { ApiError } from '../../src/utils/ApiError';
import { createLogger } from '../../src/utils/logger';

function createMinimalModelsStub(): ModelsRegistry {
  return {
    workspace: {
      findById: vi.fn(),
      findBySlug: vi.fn(),
      deductCreditsAtomically: vi.fn(),
      refundCreditsAtomically: vi.fn(),
      overrideCredits: vi.fn(),
    },
    user: {
      findByEmailWithWorkspace: vi.fn(),
      findPublicById: vi.fn(),
      findByIdWithWorkspace: vi.fn(),
      findByIdInWorkspace: vi.fn(),
      listInWorkspace: vi.fn(),
      createInWorkspace: vi.fn(),
      createWorkspaceAndAdmin: vi.fn(),
    },
    refreshToken: {
      create: vi.fn(),
      findByTokenHash: vi.fn(),
      rotateAtomically: vi.fn(),
      revokeByTokenHash: vi.fn(),
      revokeFamily: vi.fn(),
    },
    lead: {
      listInWorkspace: vi.fn(),
      findByIdInWorkspace: vi.fn(),
      createInWorkspace: vi.fn(),
      updateInWorkspace: vi.fn(),
      deleteInWorkspace: vi.fn(),
    },
    auditReport: {
      createAndUpdateLead: vi.fn(),
      findLatestByLeadInWorkspace: vi.fn(),
      listByLeadInWorkspace: vi.fn(),
    },
    billing: {
      recordWebhookAndCreditWorkspace: vi.fn(),
      recordFailedWebhook: vi.fn(),
      recordIgnoredWebhook: vi.fn(),
      listWebhookEventsInWorkspace: vi.fn(),
      listTransactionsInWorkspace: vi.fn(),
      listRecentTransactionsInWorkspace: vi.fn(),
    },
  };
}

describe('Billing schemas, server-authoritative pack catalog, and Stripe Test Mode guard', () => {
  it('defines server-authoritative credit packs and blocks client-supplied price or credit overrides', () => {
    expect(CREDIT_PACK_CATALOG.STARTER_50.credits).toBe(50);
    expect(CREDIT_PACK_CATALOG.GROWTH_200.credits).toBe(200);
    expect(CREDIT_PACK_CATALOG.AGENCY_500.credits).toBe(500);

    expect(createCheckoutBodySchema.safeParse({ packId: 'GROWTH_200' }).success).toBe(true);
    expect(
      createCheckoutBodySchema.safeParse({
        packId: 'STARTER_50',
        amountCents: 1,
        credits: 9999,
      }).success,
    ).toBe(false);
    expect(createCheckoutBodySchema.safeParse({ packId: 'FREE_UNLIMITED' }).success).toBe(false);
  });

  it('validates pagination bounds and quota overrides strictly', () => {
    expect(billingPaginationQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(billingPaginationQuerySchema.safeParse({ limit: '250' }).success).toBe(false);
    expect(quotaOverrideBodySchema.safeParse({ auditCredits: -1 }).success).toBe(false);
    expect(quotaOverrideBodySchema.safeParse({ auditCredits: 500, planTier: 'ENTERPRISE' }).success).toBe(
      true,
    );
  });

  it('rejects live Stripe keys (sk_live_*) and unconfigured Stripe keys explicitly', async () => {
    const adminUser: AuthenticatedUser = {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'admin@billing.test',
      role: 'ADMIN',
      workspaceId: '22222222-2222-4222-8222-222222222222',
    };

    const liveKeyEnv = parseEnv({
      NODE_ENV: 'test',
      PORT: '4000',
      DATABASE_URL: 'postgresql://postgres:test@127.0.0.1:5432/leadpulse_test?schema=public',
      REDIS_URL: 'redis://127.0.0.1:6379',
      JWT_ACCESS_SECRET: 'billing_unit_access_secret_at_least_32_characters_01',
      JWT_REFRESH_SECRET: 'billing_unit_refresh_secret_at_least_32_characters_02',
      CORS_ORIGINS: 'http://localhost:5173',
      STRIPE_SECRET_KEY: 'sk_live_not_allowed_in_test_mode',
    });

    const serviceWithLiveKey = createBillingService({
      models: createMinimalModelsStub(),
      env: liveKeyEnv,
      logger: createLogger({ level: 'silent' }),
    });

    try {
      await serviceWithLiveKey.createCheckoutSession(adminUser, { packId: 'STARTER_50' });
      expect.unreachable('Expected STRIPE_TEST_MODE_ONLY error');
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(ApiError);
      if (err instanceof ApiError) {
        expect(err.statusCode).toBe(400);
        expect(err.code).toBe('STRIPE_TEST_MODE_ONLY');
      }
    }

    const noKeyEnv = parseEnv({
      NODE_ENV: 'test',
      PORT: '4000',
      DATABASE_URL: 'postgresql://postgres:test@127.0.0.1:5432/leadpulse_test?schema=public',
      REDIS_URL: 'redis://127.0.0.1:6379',
      JWT_ACCESS_SECRET: 'billing_unit_access_secret_at_least_32_characters_01',
      JWT_REFRESH_SECRET: 'billing_unit_refresh_secret_at_least_32_characters_02',
      CORS_ORIGINS: 'http://localhost:5173',
    });

    const serviceWithoutKey = createBillingService({
      models: createMinimalModelsStub(),
      env: noKeyEnv,
      logger: createLogger({ level: 'silent' }),
    });

    try {
      await serviceWithoutKey.createCheckoutSession(adminUser, { packId: 'STARTER_50' });
      expect.unreachable('Expected STRIPE_NOT_CONFIGURED error');
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(ApiError);
      if (err instanceof ApiError) {
        expect(err.statusCode).toBe(502);
        expect(err.code).toBe('STRIPE_NOT_CONFIGURED');
      }
    }
  });
});

