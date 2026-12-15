import { WebhookEventStatus, type PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import Stripe from 'stripe';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import type { AppEnv } from '../../src/config/env';
import { createModels } from '../../src/models';
import { createV1Routers } from '../../src/routes';
import type {
  StripeCheckoutSessionInfo,
  StripeClientAdapter,
} from '../../src/services/billing.service';
import { createLogger } from '../../src/utils/logger';
import {
  cleanTestDatabase,
  createStubRedisManager,
  createTestPrismaClient,
  loadTestEnv,
} from '../helpers/testDb';

const TEST_STRIPE_SECRET = 'sk_test_leadpulse_integration_mock_key_0001';
const TEST_WEBHOOK_SECRET = 'whsec_leadpulse_integration_signing_secret_0001';

describe('Phase 6 Integration Suite — Stripe Test Checkout, Raw-Body Idempotent Webhooks & ADMIN Billing Console (leadpulse_test)', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let app: Express;
  let realStripeForSigning: Stripe;

  const checkoutSessions = new Map<string, StripeCheckoutSessionInfo>();
  const createCheckoutSpy = vi.fn();

  let adminAToken: string;
  let managerAToken: string;
  let agentAToken: string;
  let adminBToken: string;
  let workspaceAId: string;
  let adminAUserId: string;

  function signStripePayload(eventBody: Record<string, unknown>, secret = TEST_WEBHOOK_SECRET): {
    rawPayload: string;
    signature: string;
  } {
    const rawPayload = JSON.stringify(eventBody);
    const signature = realStripeForSigning.webhooks.generateTestHeaderString({
      payload: rawPayload,
      secret,
    });
    return { rawPayload, signature };
  }

  beforeAll(() => {
    realStripeForSigning = new Stripe(TEST_STRIPE_SECRET);

    env = loadTestEnv({
      RATE_LIMIT_ENABLED: 'false',
      STRIPE_SECRET_KEY: TEST_STRIPE_SECRET,
      STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      FRONTEND_URL: 'http://localhost:5173',
    });

    prisma = createTestPrismaClient(env);
    const models = createModels(prisma);
    const redis = createStubRedisManager(false);
    const silentLogger = createLogger({ level: 'silent' });

    // Mock ONLY outbound Stripe Checkout HTTP calls; use REAL Stripe HMAC constructEvent!
    const stripeAdapter: StripeClientAdapter = {
      async createCheckoutSession(params) {
        createCheckoutSpy(params);
        const sessionId = `cs_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
        checkoutSessions.set(sessionId, {
          id: sessionId,
          url: checkoutUrl,
          status: 'open',
          paymentStatus: 'unpaid',
          amountTotal: params.pack.amountCents,
          currency: params.pack.currency,
          metadata: {
            workspaceId: params.workspaceId,
            userId: params.userId,
            packId: params.pack.id,
            credits: String(params.pack.credits),
            planTier: params.pack.planTier,
          },
        });
        return { sessionId, checkoutUrl };
      },

      async retrieveCheckoutSession(sessionId: string) {
        const session = checkoutSessions.get(sessionId);
        if (!session) {
          throw new Error('No such checkout.session');
        }
        return session;
      },

      constructWebhookEvent(rawBody: Buffer, signatureHeader: string, webhookSecret: string) {
        return realStripeForSigning.webhooks.constructEvent(
          rawBody,
          signatureHeader,
          webhookSecret,
        );
      },
    };

    const { apiRouter, webhookRouter } = createV1Routers({
      env,
      models,
      redis,
      logger: silentLogger,
      stripeAdapter,
    });

    app = createApp({
      env,
      redis,
      logger: silentLogger,
      webhookRouter,
      apiRouter,
    });
  });

  beforeEach(async () => {
    await cleanTestDatabase(prisma, env.DATABASE_URL);
    checkoutSessions.clear();
    createCheckoutSpy.mockClear();

    // Workspace A: ADMIN, MANAGER, AGENT
    const regA = await request(app).post('/api/v1/auth/register').send({
      name: 'Billing Admin A',
      email: 'admin-a@billing.test',
      password: 'Password123!',
      workspaceName: 'Billing Agency A',
    });
    adminAToken = regA.body.data.accessToken as string;
    workspaceAId = regA.body.data.workspace.id as string;
    adminAUserId = regA.body.data.user.id as string;

    await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Billing Manager A',
        email: 'manager-a@billing.test',
        password: 'Password123!',
        role: 'MANAGER',
      });

    await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Billing Agent A',
        email: 'agent-a@billing.test',
        password: 'Password123!',
        role: 'AGENT',
      });

    managerAToken = (
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'manager-a@billing.test', password: 'Password123!' })
    ).body.data.accessToken as string;

    agentAToken = (
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'agent-a@billing.test', password: 'Password123!' })
    ).body.data.accessToken as string;

    // Workspace B: ADMIN B
    const regB = await request(app).post('/api/v1/auth/register').send({
      name: 'Billing Admin B',
      email: 'admin-b@billing.test',
      password: 'Password123!',
      workspaceName: 'Billing Agency B',
    });
    adminBToken = regB.body.data.accessToken as string;
  });

  afterAll(async () => {
    await cleanTestDatabase(prisma, env.DATABASE_URL);
    await prisma.$disconnect();
  });

  it('creates server-authoritative Stripe Test Checkout sessions, validates session ownership, and never grants credits on checkout alone', async () => {
    // 1. Client attempting to override price/credits -> 422
    const tamperedCheckout = await request(app)
      .post('/api/v1/billing/checkout')
      .set('Authorization', `Bearer ${managerAToken}`)
      .send({ packId: 'GROWTH_200', amountCents: 1, credits: 9999 });
    expect(tamperedCheckout.status).toBe(422);

    // 2. AGENT forbidden from initiating checkout -> 403
    expect(
      (
        await request(app)
          .post('/api/v1/billing/checkout')
          .set('Authorization', `Bearer ${agentAToken}`)
          .send({ packId: 'STARTER_50' })
      ).status,
    ).toBe(403);

    // 3. MANAGER initiates GROWTH_200 -> 200, credits still 10 (webhook has not fired!)
    const checkout = await request(app)
      .post('/api/v1/billing/checkout')
      .set('Authorization', `Bearer ${managerAToken}`)
      .send({ packId: 'GROWTH_200' });

    expect(checkout.status).toBe(200);
    expect(checkout.body.data.pack.id).toBe('GROWTH_200');
    expect(checkout.body.data.pack.amountCents).toBe(4900);
    expect(checkout.body.data.pack.credits).toBe(200);
    expect(checkout.body.data.checkoutUrl).toContain('checkout.stripe.com');
    const sessionId = checkout.body.data.sessionId as string;

    // 4. Owning workspace ADMIN and MANAGER can inspect checkout session status (still unpaid, 0 credits added)
    const ownStatus = await request(app)
      .get(`/api/v1/billing/checkout/${sessionId}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(ownStatus.status).toBe(200);
    expect(ownStatus.body.data.sessionId).toBe(sessionId);
    expect(ownStatus.body.data.packId).toBe('GROWTH_200');

    const managerStatus = await request(app)
      .get(`/api/v1/billing/checkout/${sessionId}`)
      .set('Authorization', `Bearer ${managerAToken}`);
    expect(managerStatus.status).toBe(200);

    // AGENT forbidden from inspecting checkout session -> 403
    const agentCheckoutStatus = await request(app)
      .get(`/api/v1/billing/checkout/${sessionId}`)
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(agentCheckoutStatus.status).toBe(403);
    expect(agentCheckoutStatus.body.error.code).toBe('FORBIDDEN');

    // 5. Cross-workspace ADMIN B cannot inspect Workspace A's session -> 404
    const crossStatus = await request(app)
      .get(`/api/v1/billing/checkout/${sessionId}`)
      .set('Authorization', `Bearer ${adminBToken}`);
    expect(crossStatus.status).toBe(404);
    expect(crossStatus.body.error.code).toBe('CHECKOUT_SESSION_NOT_FOUND');

    // Credits remain unchanged at 10 (never trust checkout redirect/retrieval as payment proof)
    const ws = await prisma.workspace.findUnique({ where: { id: workspaceAId } });
    expect(ws?.auditCredits).toBe(10);
  });

  it('rejects missing, invalid, tampered, and live-mode Stripe webhook signatures with 400', async () => {
    const validEvent = {
      id: 'evt_test_sig_001',
      object: 'event',
      type: 'checkout.session.completed',
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: 'cs_test_001',
          object: 'checkout.session',
          payment_status: 'paid',
          amount_total: 4900,
          currency: 'usd',
          metadata: {
            workspaceId: workspaceAId,
            userId: adminAUserId,
            packId: 'GROWTH_200',
          },
        },
      },
    };

    // 1. Missing stripe-signature header -> 400
    const missingSig = await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(validEvent));
    expect(missingSig.status).toBe(400);
    expect(missingSig.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    // 2. Signed with wrong secret -> 400
    const wrongSig = signStripePayload(validEvent, 'whsec_completely_wrong_secret');
    const badSecretRes = await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', wrongSig.signature)
      .send(wrongSig.rawPayload);
    expect(badSecretRes.status).toBe(400);
    expect(badSecretRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    // 3. Tampered payload after signing -> 400
    const goodSig = signStripePayload(validEvent);
    const tamperedBody = goodSig.rawPayload.replace('GROWTH_200', 'AGENCY_500');
    const tamperedRes = await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', goodSig.signature)
      .send(tamperedBody);
    expect(tamperedRes.status).toBe(400);
    expect(tamperedRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    // 4. Live-mode event (livemode: true) -> 400 STRIPE_TEST_MODE_ONLY
    const liveEvent = signStripePayload({ ...validEvent, id: 'evt_live_blocked', livemode: true });
    const liveRes = await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', liveEvent.signature)
      .send(liveEvent.rawPayload);
    expect(liveRes.status).toBe(400);
    expect(liveRes.body.error.code).toBe('STRIPE_TEST_MODE_ONLY');

    // Confirm zero credits were granted
    const ws = await prisma.workspace.findUnique({ where: { id: workspaceAId } });
    expect(ws?.auditCredits).toBe(10);
  });

  it('fulfills credits atomically once on signed webhook, resists sequential and concurrent duplicate deliveries, and handles failed/expired/unpaid/ignored events', async () => {
    // 1. Valid paid checkout.session.completed (GROWTH_200 -> +200 credits: 10 -> 210)
    const paidSigned = signStripePayload({
      id: 'evt_test_growth_001',
      object: 'event',
      type: 'checkout.session.completed',
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: 'cs_test_growth_001',
          object: 'checkout.session',
          payment_status: 'paid',
          amount_total: 4900,
          currency: 'usd',
          metadata: {
            workspaceId: workspaceAId,
            userId: adminAUserId,
            packId: 'GROWTH_200',
          },
        },
      },
    });

    const first = await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', paidSigned.signature)
      .send(paidSigned.rawPayload);

    expect(first.status).toBe(200);
    expect(first.body.data.duplicate).toBe(false);
    expect(first.body.data.status).toBe('credited');
    expect(first.body.data.creditsAdded).toBe(200);
    expect(first.body.data.newCreditBalance).toBe(210);

    // 2. Sequential duplicate replay -> 200 duplicate=true, 0 extra credits
    const sequentialDup = await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', paidSigned.signature)
      .send(paidSigned.rawPayload);

    expect(sequentialDup.status).toBe(200);
    expect(sequentialDup.body.data.duplicate).toBe(true);
    expect(sequentialDup.body.data.creditsAdded).toBe(0);

    // 3. Concurrent duplicate deliveries (3 simultaneous requests for same event ID) -> strictly +50 once!
    const concurrentSigned = signStripePayload({
      id: 'evt_test_concurrent_001',
      object: 'event',
      type: 'checkout.session.completed',
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: 'cs_test_concurrent_001',
          object: 'checkout.session',
          payment_status: 'paid',
          amount_total: 1900,
          currency: 'usd',
          metadata: {
            workspaceId: workspaceAId,
            userId: adminAUserId,
            packId: 'STARTER_50',
          },
        },
      },
    });

    const [c1, c2, c3] = await Promise.all([
      request(app)
        .post('/api/v1/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', concurrentSigned.signature)
        .send(concurrentSigned.rawPayload),
      request(app)
        .post('/api/v1/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', concurrentSigned.signature)
        .send(concurrentSigned.rawPayload),
      request(app)
        .post('/api/v1/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', concurrentSigned.signature)
        .send(concurrentSigned.rawPayload),
    ]);

    expect([c1.status, c2.status, c3.status]).toEqual([200, 200, 200]);
    const totalConcurrentCredits =
      (c1.body.data.creditsAdded as number) +
      (c2.body.data.creditsAdded as number) +
      (c3.body.data.creditsAdded as number);
    expect(totalConcurrentCredits).toBe(50);

    const dupCount = [c1, c2, c3].filter((r) => r.body.data.duplicate === true).length;
    expect(dupCount).toBe(2);

    // 4. Unpaid async checkout.session.completed -> awaiting_payment, 0 credits
    const unpaidSigned = signStripePayload({
      id: 'evt_test_unpaid_001',
      object: 'event',
      type: 'checkout.session.completed',
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: 'cs_test_unpaid_001',
          object: 'checkout.session',
          payment_status: 'unpaid',
          amount_total: 9900,
          currency: 'usd',
          metadata: {
            workspaceId: workspaceAId,
            packId: 'AGENCY_500',
          },
        },
      },
    });
    const unpaidRes = await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', unpaidSigned.signature)
      .send(unpaidSigned.rawPayload);
    expect(unpaidRes.status).toBe(200);
    expect(unpaidRes.body.data.status).toBe('awaiting_payment');
    expect(unpaidRes.body.data.creditsAdded).toBe(0);

    // 5. Expired checkout session & failed payment_intent -> recorded as FAILED, 0 credits
    const expiredSigned = signStripePayload({
      id: 'evt_test_expired_001',
      object: 'event',
      type: 'checkout.session.expired',
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: 'cs_test_expired_001',
          object: 'checkout.session',
          amount_total: 4900,
          currency: 'usd',
          metadata: { workspaceId: workspaceAId },
        },
      },
    });
    const expiredRes = await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', expiredSigned.signature)
      .send(expiredSigned.rawPayload);
    expect(expiredRes.status).toBe(200);
    expect(expiredRes.body.data.status).toBe('failed_recorded');

    const failedDbEvent = await prisma.webhookEvent.findUnique({
      where: { externalEventId: 'evt_test_expired_001' },
    });
    expect(failedDbEvent?.status).toBe(WebhookEventStatus.FAILED);
    expect(failedDbEvent?.creditsAdded).toBe(0);

    // 6. Unhandled / out-of-order event -> ignored cleanly
    const ignoredSigned = signStripePayload({
      id: 'evt_test_ignored_001',
      object: 'event',
      type: 'customer.created',
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: { object: { id: 'cus_test_001', object: 'customer' } },
    });
    const ignoredRes = await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', ignoredSigned.signature)
      .send(ignoredSigned.rawPayload);
    expect(ignoredRes.status).toBe(200);
    expect(ignoredRes.body.data.status).toBe('ignored');

    // Final workspace balance MUST be strictly 10 + 200 + 50 = 260
    const finalWs = await prisma.workspace.findUnique({ where: { id: workspaceAId } });
    expect(finalWs?.auditCredits).toBe(260);
  });

  it('enforces ADMIN-only RBAC and workspace isolation on billing webhooks, transaction history, and quota override', async () => {
    // Seed one processed Stripe webhook for Workspace A
    const paidSigned = signStripePayload({
      id: 'evt_test_console_001',
      object: 'event',
      type: 'checkout.session.completed',
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: 'cs_test_console_001',
          object: 'checkout.session',
          payment_status: 'paid',
          amount_total: 1900,
          currency: 'usd',
          metadata: {
            workspaceId: workspaceAId,
            userId: adminAUserId,
            packId: 'STARTER_50',
          },
        },
      },
    });
    await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', paidSigned.signature)
      .send(paidSigned.rawPayload);

    // Summary accessible to ADMIN & MANAGER (for Stripe plan upgrades), blocked (403) for AGENT
    const managerSummary = await request(app)
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${managerAToken}`);
    expect(managerSummary.status).toBe(200);
    expect(managerSummary.body.data.workspace.auditCredits).toBe(60);
    expect(managerSummary.body.data.creditPacks).toHaveLength(3);

    const agentSummary = await request(app)
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(agentSummary.status).toBe(403);
    expect(agentSummary.body.error.code).toBe('FORBIDDEN');

    // MANAGER and AGENT MUST be blocked (403) from all ADMIN-only billing endpoints
    for (const token of [managerAToken, agentAToken]) {
      expect(
        (await request(app).get('/api/v1/billing/webhooks').set('Authorization', `Bearer ${token}`))
          .status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .get('/api/v1/billing/transactions')
            .set('Authorization', `Bearer ${token}`)
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .patch('/api/v1/billing/quota')
            .set('Authorization', `Bearer ${token}`)
            .send({ auditCredits: 500 })
        ).status,
      ).toBe(403);
    }

    // ADMIN A views paginated webhook audit log & credit transactions
    const webhooksA = await request(app)
      .get('/api/v1/billing/webhooks?page=1&limit=10')
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(webhooksA.status).toBe(200);
    expect(webhooksA.body.meta).toEqual({ total: 1, page: 1, limit: 10, totalPages: 1 });
    expect(webhooksA.body.data[0].externalEventId).toBe('evt_test_console_001');

    // ADMIN A overrides workspace quota -> recorded in transaction ledger
    const overrideRes = await request(app)
      .patch('/api/v1/billing/quota')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        auditCredits: 500,
        planTier: 'ENTERPRISE',
        reasonNote: 'Agency pilot grant',
      });
    expect(overrideRes.status).toBe(200);
    expect(overrideRes.body.data.auditCredits).toBe(500);
    expect(overrideRes.body.data.planTier).toBe('ENTERPRISE');

    const txA = await request(app)
      .get('/api/v1/billing/transactions?page=1&limit=10')
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(txA.status).toBe(200);
    // STARTER_GRANT (+10), STRIPE_TOPUP (+50), ADMIN_OVERRIDE (+440)
    expect(txA.body.meta.total).toBe(3);

    // Workspace B ADMIN B sees 0 Workspace A webhook events and only its own starter grant transaction
    const webhooksB = await request(app)
      .get('/api/v1/billing/webhooks')
      .set('Authorization', `Bearer ${adminBToken}`);
    expect(webhooksB.status).toBe(200);
    expect(webhooksB.body.meta.total).toBe(0);

    const txB = await request(app)
      .get('/api/v1/billing/transactions')
      .set('Authorization', `Bearer ${adminBToken}`);
    expect(txB.status).toBe(200);
    expect(txB.body.meta.total).toBe(1);
  });
});

