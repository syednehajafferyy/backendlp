import type { Prisma } from '@prisma/client';
import type { Logger } from 'pino';
import Stripe from 'stripe';
import { z } from 'zod';
import type { AppEnv } from '../config/env';
import {
  toWorkspaceDto,
  type CreditTransactionDto,
  type ModelsRegistry,
  type PaginationMeta,
  type WebhookEventDto,
  type WorkspaceDto,
} from '../models';
import {
  CREDIT_PACK_CATALOG,
  CREDIT_PACK_LIST,
  creditPackIdSchema,
  type BillingPaginationQuery,
  type CreateCheckoutBody,
  type CreditPackDefinition,
  type QuotaOverrideBody,
} from '../schemas/billing.schema';
import type { AuthenticatedUser } from '../types/express';
import { ApiError } from '../utils/ApiError';
import { logger as defaultLogger } from '../utils/logger';

export interface StripeCheckoutSessionInfo {
  readonly id: string;
  readonly url: string | null;
  readonly status: string | null;
  readonly paymentStatus: string;
  readonly amountTotal: number | null;
  readonly currency: string | null;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface StripeClientAdapter {
  createCheckoutSession(params: {
    readonly pack: CreditPackDefinition;
    readonly workspaceId: string;
    readonly userId: string;
    readonly customerEmail: string;
    readonly successUrl: string;
    readonly cancelUrl: string;
  }): Promise<{ readonly sessionId: string; readonly checkoutUrl: string }>;

  retrieveCheckoutSession(sessionId: string): Promise<StripeCheckoutSessionInfo>;

  constructWebhookEvent(
    rawBody: Buffer,
    signatureHeader: string,
    webhookSecret: string,
  ): Stripe.Event;
}

export interface BillingSummaryResult {
  readonly workspace: WorkspaceDto;
  readonly stripeConfigured: boolean;
  readonly creditPacks: ReadonlyArray<CreditPackDefinition>;
}

export interface CheckoutInitResult {
  readonly sessionId: string;
  readonly checkoutUrl: string;
  readonly pack: CreditPackDefinition;
}

export interface CheckoutStatusResult {
  readonly sessionId: string;
  readonly status: string | null;
  readonly paymentStatus: string;
  readonly amountTotal: number | null;
  readonly currency: string | null;
  readonly packId: string | null;
  readonly note: string;
}

export interface StripeWebhookOutcome {
  readonly received: true;
  readonly eventId: string;
  readonly eventType: string;
  readonly duplicate: boolean;
  readonly status: 'credited' | 'awaiting_payment' | 'failed_recorded' | 'ignored';
  readonly creditsAdded: number;
  readonly newCreditBalance?: number;
}

export interface BillingServiceDependencies {
  readonly models: ModelsRegistry;
  readonly env: AppEnv;
  readonly logger?: Logger;
  readonly stripeAdapter?: StripeClientAdapter;
}

const uuidSchema = z.string().uuid();

const checkoutMetadataSchema = z.object({
  workspaceId: uuidSchema,
  userId: uuidSchema.optional(),
  packId: creditPackIdSchema,
});

function createDefaultStripeAdapter(secretKey: string): StripeClientAdapter {
  if (!secretKey.startsWith('sk_test_')) {
    throw ApiError.badRequest(
      'LeadPulse billing is restricted to Stripe Test Mode secret keys (sk_test_*) only',
      'STRIPE_TEST_MODE_ONLY',
    );
  }

  const stripe = new Stripe(secretKey);

  return {
    async createCheckoutSession(params) {
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer_email: params.customerEmail,
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: params.pack.currency,
              unit_amount: params.pack.amountCents,
              product_data: {
                name: params.pack.name,
                description: params.pack.description,
              },
            },
          },
        ],
        metadata: {
          workspaceId: params.workspaceId,
          userId: params.userId,
          packId: params.pack.id,
          credits: String(params.pack.credits),
          planTier: params.pack.planTier,
        },
        success_url: params.successUrl,
        cancel_url: params.cancelUrl,
      });

      if (!session.url) {
        throw ApiError.badGateway(
          'Stripe Checkout session did not return a redirect URL',
          'STRIPE_CHECKOUT_ERROR',
        );
      }

      return {
        sessionId: session.id,
        checkoutUrl: session.url,
      };
    },

    async retrieveCheckoutSession(sessionId: string): Promise<StripeCheckoutSessionInfo> {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      const metadata: Record<string, string> = {};
      if (session.metadata) {
        for (const [key, val] of Object.entries(session.metadata)) {
          if (typeof val === 'string') {
            metadata[key] = val;
          }
        }
      }
      return {
        id: session.id,
        url: session.url,
        status: session.status,
        paymentStatus: session.payment_status,
        amountTotal: session.amount_total,
        currency: session.currency,
        metadata,
      };
    },

    constructWebhookEvent(
      rawBody: Buffer,
      signatureHeader: string,
      webhookSecret: string,
    ): Stripe.Event {
      return stripe.webhooks.constructEvent(rawBody, signatureHeader, webhookSecret);
    },
  };
}

function toSafeWebhookJsonPayload(event: Stripe.Event): Prisma.InputJsonObject {
  const dataObject = event.data.object;
  const objectId =
    'id' in dataObject && typeof dataObject.id === 'string' ? dataObject.id : null;
  const paymentStatus =
    'payment_status' in dataObject && typeof dataObject.payment_status === 'string'
      ? dataObject.payment_status
      : null;

  return {
    id: event.id,
    type: event.type,
    created: event.created,
    livemode: event.livemode,
    objectId,
    paymentStatus,
  };
}

function extractSessionObjectFromEvent(event: Stripe.Event): {
  readonly id: string;
  readonly paymentStatus: string | null;
  readonly amountTotal: number;
  readonly currency: string;
  readonly metadata: Readonly<Record<string, string>>;
} | null {
  const obj = event.data.object;
  if (!('object' in obj) || obj.object !== 'checkout.session') {
    return null;
  }

  const metadata: Record<string, string> = {};
  if ('metadata' in obj && obj.metadata && typeof obj.metadata === 'object') {
    for (const [k, v] of Object.entries(obj.metadata)) {
      if (typeof v === 'string') {
        metadata[k] = v;
      }
    }
  }

  return {
    id: 'id' in obj && typeof obj.id === 'string' ? obj.id : event.id,
    paymentStatus:
      'payment_status' in obj && typeof obj.payment_status === 'string'
        ? obj.payment_status
        : null,
    amountTotal:
      'amount_total' in obj && typeof obj.amount_total === 'number'
        ? obj.amount_total
        : 0,
    currency:
      'currency' in obj && typeof obj.currency === 'string' ? obj.currency : 'usd',
    metadata,
  };
}

function extractPaymentIntentMetadata(event: Stripe.Event): {
  readonly workspaceId: string | null;
  readonly amount: number;
  readonly currency: string;
} {
  const obj = event.data.object;
  let workspaceId: string | null = null;
  if ('metadata' in obj && obj.metadata && typeof obj.metadata === 'object') {
    const rawWs =
      'workspaceId' in obj.metadata ? obj.metadata.workspaceId : undefined;
    if (typeof rawWs === 'string' && uuidSchema.safeParse(rawWs).success) {
      workspaceId = rawWs;
    }
  }

  const amount =
    'amount' in obj && typeof obj.amount === 'number'
      ? obj.amount
      : 'amount_total' in obj && typeof obj.amount_total === 'number'
        ? obj.amount_total
        : 0;
  const currency =
    'currency' in obj && typeof obj.currency === 'string' ? obj.currency : 'usd';

  return { workspaceId, amount, currency };
}

export function createBillingService(deps: BillingServiceDependencies) {
  const { models, env } = deps;
  const log = deps.logger ?? defaultLogger;

  let cachedAdapter: StripeClientAdapter | null = deps.stripeAdapter ?? null;

  function resolveStripeAdapter(): StripeClientAdapter {
    if (cachedAdapter) {
      return cachedAdapter;
    }
    if (!env.STRIPE_SECRET_KEY) {
      throw ApiError.badGateway(
        'Stripe Test Mode billing is not configured on this server',
        'STRIPE_NOT_CONFIGURED',
      );
    }
    cachedAdapter = createDefaultStripeAdapter(env.STRIPE_SECRET_KEY);
    return cachedAdapter;
  }

  return {
    async getSummary(authUser: AuthenticatedUser): Promise<BillingSummaryResult> {
      if (authUser.role !== 'ADMIN' && authUser.role !== 'MANAGER') {
        throw ApiError.forbidden(
          'Only ADMIN or MANAGER can access workspace billing summary',
          'FORBIDDEN',
        );
      }

      const workspace = await models.workspace.findById(authUser.workspaceId);
      if (!workspace) {
        throw ApiError.notFound('Workspace not found', 'WORKSPACE_NOT_FOUND');
      }

      return {
        workspace: toWorkspaceDto(workspace),
        stripeConfigured: env.integrations.stripeCheckoutConfigured,
        creditPacks: CREDIT_PACK_LIST,
      };
    },

    async createCheckoutSession(
      authUser: AuthenticatedUser,
      body: CreateCheckoutBody,
    ): Promise<CheckoutInitResult> {
      if (authUser.role !== 'ADMIN' && authUser.role !== 'MANAGER') {
        throw ApiError.forbidden(
          'Only ADMIN or MANAGER can initiate billing checkout sessions',
          'FORBIDDEN',
        );
      }

      const pack = CREDIT_PACK_CATALOG[body.packId];
      const adapter = resolveStripeAdapter();

      const frontendBase = env.FRONTEND_URL.replace(/\/+$/, '');
      const successUrl = `${frontendBase}/billing?status=success&session_id={CHECKOUT_SESSION_ID}`;
      const cancelUrl = `${frontendBase}/billing?status=cancelled`;

      try {
        const created = await adapter.createCheckoutSession({
          pack,
          workspaceId: authUser.workspaceId,
          userId: authUser.id,
          customerEmail: authUser.email,
          successUrl,
          cancelUrl,
        });

        log.info(
          {
            workspaceId: authUser.workspaceId,
            userId: authUser.id,
            packId: pack.id,
            sessionId: created.sessionId,
          },
          'Stripe Test Mode Checkout session created',
        );

        return {
          sessionId: created.sessionId,
          checkoutUrl: created.checkoutUrl,
          pack,
        };
      } catch (err: unknown) {
        if (err instanceof ApiError) throw err;
        log.error(
          {
            workspaceId: authUser.workspaceId,
            packId: pack.id,
            error: err instanceof Error ? err.message : 'Stripe error',
          },
          'Failed to create Stripe Checkout session',
        );
        throw ApiError.badGateway(
          'Failed to initiate Stripe Checkout session',
          'STRIPE_CHECKOUT_ERROR',
        );
      }
    },

    /**
     * Read-only session inspection verifying workspace ownership.
     * NEVER grants credits — credits are granted strictly via signature-verified webhooks.
     */
    async getCheckoutSessionStatus(
      authUser: AuthenticatedUser,
      sessionId: string,
    ): Promise<CheckoutStatusResult> {
      if (authUser.role !== 'ADMIN' && authUser.role !== 'MANAGER') {
        throw ApiError.forbidden(
          'Only ADMIN or MANAGER can inspect checkout sessions',
          'FORBIDDEN',
        );
      }

      const adapter = resolveStripeAdapter();

      let session: StripeCheckoutSessionInfo;
      try {
        session = await adapter.retrieveCheckoutSession(sessionId);
      } catch (err: unknown) {
        if (err instanceof ApiError) throw err;
        throw ApiError.notFound('Checkout session not found', 'CHECKOUT_SESSION_NOT_FOUND');
      }

      if (session.metadata.workspaceId !== authUser.workspaceId) {
        throw ApiError.notFound('Checkout session not found', 'CHECKOUT_SESSION_NOT_FOUND');
      }

      return {
        sessionId: session.id,
        status: session.status,
        paymentStatus: session.paymentStatus,
        amountTotal: session.amountTotal,
        currency: session.currency,
        packId: session.metadata.packId ?? null,
        note: 'Credits are fulfilled asynchronously once the signature-verified Stripe webhook is processed.',
      };
    },

    async handleStripeWebhook(
      rawBody: Buffer,
      signatureHeader: string | undefined,
    ): Promise<StripeWebhookOutcome> {
      if (!signatureHeader || signatureHeader.trim().length === 0) {
        throw ApiError.badRequest(
          'Missing stripe-signature header',
          'INVALID_WEBHOOK_SIGNATURE',
        );
      }

      if (!env.STRIPE_WEBHOOK_SECRET) {
        throw ApiError.badGateway(
          'Stripe webhook secret is not configured on this server',
          'STRIPE_WEBHOOK_NOT_CONFIGURED',
        );
      }

      const adapter = resolveStripeAdapter();

      let event: Stripe.Event;
      try {
        event = adapter.constructWebhookEvent(
          rawBody,
          signatureHeader,
          env.STRIPE_WEBHOOK_SECRET,
        );
      } catch {
        throw ApiError.badRequest(
          'Stripe webhook signature verification failed',
          'INVALID_WEBHOOK_SIGNATURE',
        );
      }

      // Reject live-mode events explicitly (LeadPulse is Stripe Test Mode only)
      if (event.livemode) {
        throw ApiError.badRequest(
          'Live-mode Stripe webhook events are rejected; Test Mode only',
          'STRIPE_TEST_MODE_ONLY',
        );
      }

      const safePayload = toSafeWebhookJsonPayload(event);

      // 1. Successful Checkout / Async Payment Fulfillment
      if (
        event.type === 'checkout.session.completed' ||
        event.type === 'checkout.session.async_payment_succeeded'
      ) {
        const session = extractSessionObjectFromEvent(event);
        if (!session) {
          const ignored = await models.billing.recordIgnoredWebhook({
            provider: 'stripe',
            externalEventId: event.id,
            eventType: event.type,
            payload: safePayload,
          });
          return {
            received: true,
            eventId: event.id,
            eventType: event.type,
            duplicate: ignored.duplicate,
            status: 'ignored',
            creditsAdded: 0,
          };
        }

        // Never grant credits until Stripe confirms payment_status === 'paid'
        if (session.paymentStatus !== 'paid') {
          const wsId =
            session.metadata.workspaceId &&
            uuidSchema.safeParse(session.metadata.workspaceId).success
              ? session.metadata.workspaceId
              : null;
          const ignored = await models.billing.recordIgnoredWebhook({
            workspaceId: wsId,
            provider: 'stripe',
            externalEventId: event.id,
            eventType: event.type,
            payload: safePayload,
          });
          return {
            received: true,
            eventId: event.id,
            eventType: event.type,
            duplicate: ignored.duplicate,
            status: 'awaiting_payment',
            creditsAdded: 0,
          };
        }

        const parsedMeta = checkoutMetadataSchema.safeParse(session.metadata);
        if (!parsedMeta.success) {
          const failed = await models.billing.recordFailedWebhook({
            workspaceId: null,
            provider: 'stripe',
            externalEventId: event.id,
            eventType: event.type,
            amount: session.amountTotal,
            currency: session.currency,
            payload: safePayload,
          });
          return {
            received: true,
            eventId: event.id,
            eventType: event.type,
            duplicate: failed.duplicate,
            status: 'failed_recorded',
            creditsAdded: 0,
          };
        }

        const { workspaceId, userId, packId } = parsedMeta.data;
        const authoritativePack = CREDIT_PACK_CATALOG[packId];

        // Verify workspace exists before attempting credit transaction
        const workspace = await models.workspace.findById(workspaceId);
        if (!workspace) {
          const failed = await models.billing.recordFailedWebhook({
            workspaceId: null,
            provider: 'stripe',
            externalEventId: event.id,
            eventType: event.type,
            amount: session.amountTotal,
            currency: session.currency,
            payload: safePayload,
          });
          return {
            received: true,
            eventId: event.id,
            eventType: event.type,
            duplicate: failed.duplicate,
            status: 'failed_recorded',
            creditsAdded: 0,
          };
        }

        // Atomic single-transaction idempotent fulfillment (PostgreSQL UNIQUE externalEventId)
        const result = await models.billing.recordWebhookAndCreditWorkspace({
          workspaceId,
          userId: userId ?? null,
          provider: 'stripe',
          externalEventId: event.id,
          eventType: event.type,
          amount: session.amountTotal || authoritativePack.amountCents,
          currency: session.currency || authoritativePack.currency,
          creditsToAdd: authoritativePack.credits,
          upgradePlanTier: authoritativePack.planTier,
          payload: safePayload,
        });

        if (result.duplicate) {
          log.info(
            { eventId: event.id, workspaceId },
            'Duplicate Stripe webhook ignored idempotently (0 credits added)',
          );
          return {
            received: true,
            eventId: event.id,
            eventType: event.type,
            duplicate: true,
            status: 'credited',
            creditsAdded: 0,
          };
        }

        log.info(
          {
            eventId: event.id,
            workspaceId,
            packId,
            creditsAdded: authoritativePack.credits,
            newCreditBalance: result.newCreditBalance,
          },
          'Stripe webhook processed idempotently and workspace credits topped up',
        );

        return {
          received: true,
          eventId: event.id,
          eventType: event.type,
          duplicate: false,
          status: 'credited',
          creditsAdded: authoritativePack.credits,
          newCreditBalance: result.newCreditBalance,
        };
      }

      // 2. Failed or Expired Payment Events — record cleanly, NEVER grant credits
      if (
        event.type === 'checkout.session.expired' ||
        event.type === 'checkout.session.async_payment_failed' ||
        event.type === 'payment_intent.payment_failed'
      ) {
        const meta = extractPaymentIntentMetadata(event);
        const validWorkspace = meta.workspaceId
          ? await models.workspace.findById(meta.workspaceId)
          : null;

        const recorded = await models.billing.recordFailedWebhook({
          workspaceId: validWorkspace ? validWorkspace.id : null,
          provider: 'stripe',
          externalEventId: event.id,
          eventType: event.type,
          amount: meta.amount,
          currency: meta.currency,
          payload: safePayload,
        });

        return {
          received: true,
          eventId: event.id,
          eventType: event.type,
          duplicate: recorded.duplicate,
          status: 'failed_recorded',
          creditsAdded: 0,
        };
      }

      // 3. Other / out-of-order Stripe event types — record as IGNORED safely
      const ignored = await models.billing.recordIgnoredWebhook({
        provider: 'stripe',
        externalEventId: event.id,
        eventType: event.type,
        payload: safePayload,
      });

      return {
        received: true,
        eventId: event.id,
        eventType: event.type,
        duplicate: ignored.duplicate,
        status: 'ignored',
        creditsAdded: 0,
      };
    },

    async listWebhookLogs(
      authUser: AuthenticatedUser,
      query: BillingPaginationQuery,
    ): Promise<{ readonly data: WebhookEventDto[]; readonly meta: PaginationMeta }> {
      if (authUser.role !== 'ADMIN') {
        throw ApiError.forbidden('Only ADMIN can view webhook audit logs', 'FORBIDDEN');
      }

      const result = await models.billing.listWebhookEventsInWorkspace({
        workspaceId: authUser.workspaceId,
        page: query.page,
        limit: query.limit,
      });

      return {
        data: result.items,
        meta: result.meta,
      };
    },

    async listCreditTransactions(
      authUser: AuthenticatedUser,
      query: BillingPaginationQuery,
    ): Promise<{ readonly data: CreditTransactionDto[]; readonly meta: PaginationMeta }> {
      if (authUser.role !== 'ADMIN') {
        throw ApiError.forbidden(
          'Only ADMIN can view workspace credit transaction history',
          'FORBIDDEN',
        );
      }

      const result = await models.billing.listTransactionsInWorkspace({
        workspaceId: authUser.workspaceId,
        page: query.page,
        limit: query.limit,
      });

      return {
        data: result.items,
        meta: result.meta,
      };
    },

    async overrideWorkspaceQuota(
      authUser: AuthenticatedUser,
      body: QuotaOverrideBody,
    ): Promise<WorkspaceDto> {
      if (authUser.role !== 'ADMIN') {
        throw ApiError.forbidden('Only ADMIN can override workspace credit quotas', 'FORBIDDEN');
      }

      const updated = await models.workspace.overrideCredits({
        workspaceId: authUser.workspaceId,
        adminUserId: authUser.id,
        newCredits: body.auditCredits,
        planTier: body.planTier,
        reasonNote: body.reasonNote,
      });

      log.info(
        {
          workspaceId: authUser.workspaceId,
          adminUserId: authUser.id,
          newCredits: updated.auditCredits,
          planTier: updated.planTier,
        },
        'ADMIN overrode workspace audit credit quota',
      );

      return toWorkspaceDto(updated);
    },
  };
}

export type BillingService = ReturnType<typeof createBillingService>;

