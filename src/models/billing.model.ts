import {
  CreditTransactionReason,
  PlanTier,
  WebhookEventStatus,
  type CreditTransaction,
  type Prisma,
  type PrismaClient,
  type WebhookEvent,
} from '@prisma/client';
import { buildPaginationMeta, type PaginationMeta } from './lead.model';

export interface WebhookEventDto {
  readonly id: string;
  readonly workspaceId: string | null;
  readonly provider: string;
  readonly externalEventId: string;
  readonly eventType: string;
  readonly amount: number;
  readonly currency: string;
  readonly creditsAdded: number;
  readonly status: WebhookEventStatus;
  readonly processedAt: string;
}

export interface CreditTransactionDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string | null;
  readonly delta: number;
  readonly reason: CreditTransactionReason;
  readonly referenceId: string | null;
  readonly createdAt: string;
}

export function toWebhookEventDto(event: WebhookEvent): WebhookEventDto {
  return {
    id: event.id,
    workspaceId: event.workspaceId,
    provider: event.provider,
    externalEventId: event.externalEventId,
    eventType: event.eventType,
    amount: event.amount,
    currency: event.currency,
    creditsAdded: event.creditsAdded,
    status: event.status,
    processedAt: event.processedAt.toISOString(),
  };
}

export function toCreditTransactionDto(tx: CreditTransaction): CreditTransactionDto {
  return {
    id: tx.id,
    workspaceId: tx.workspaceId,
    userId: tx.userId,
    delta: tx.delta,
    reason: tx.reason,
    referenceId: tx.referenceId,
    createdAt: tx.createdAt.toISOString(),
  };
}

export interface ProcessCreditTopupParams {
  readonly workspaceId: string;
  readonly userId: string | null;
  readonly provider: string;
  readonly externalEventId: string;
  readonly eventType: string;
  readonly amount: number;
  readonly currency: string;
  readonly creditsToAdd: number;
  readonly upgradePlanTier?: PlanTier;
  readonly payload: Prisma.InputJsonValue;
}

export type ProcessCreditTopupResult =
  | {
      readonly duplicate: false;
      readonly webhookEvent: WebhookEvent;
      readonly newCreditBalance: number;
    }
  | { readonly duplicate: true };

function isPrismaUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Error &&
    'code' in err &&
    err.code === 'P2002'
  );
}

export function createBillingModel(prisma: PrismaClient) {
  return {
    /**
     * Atomically records the WebhookEvent (enforcing PostgreSQL UNIQUE on externalEventId),
     * increments workspace auditCredits, and logs a CreditTransaction inside a single transaction.
     */
    async recordWebhookAndCreditWorkspace(
      params: ProcessCreditTopupParams,
    ): Promise<ProcessCreditTopupResult> {
      try {
        return await prisma.$transaction(async (tx) => {
          const webhookEvent = await tx.webhookEvent.create({
            data: {
              workspaceId: params.workspaceId,
              provider: params.provider,
              externalEventId: params.externalEventId,
              eventType: params.eventType,
              amount: params.amount,
              currency: params.currency,
              creditsAdded: params.creditsToAdd,
              status: WebhookEventStatus.PROCESSED,
              payload: params.payload,
            },
          });

          const workspace = await tx.workspace.update({
            where: { id: params.workspaceId },
            data: {
              auditCredits: { increment: params.creditsToAdd },
              ...(params.upgradePlanTier ? { planTier: params.upgradePlanTier } : {}),
            },
            select: { auditCredits: true },
          });

          await tx.creditTransaction.create({
            data: {
              workspaceId: params.workspaceId,
              userId: params.userId,
              delta: params.creditsToAdd,
              reason: CreditTransactionReason.STRIPE_TOPUP,
              referenceId: params.externalEventId,
            },
          });

          return {
            duplicate: false,
            webhookEvent,
            newCreditBalance: workspace.auditCredits,
          };
        });
      } catch (err: unknown) {
        if (isPrismaUniqueViolation(err)) {
          return { duplicate: true };
        }
        throw err;
      }
    },

    async recordFailedWebhook(params: {
      readonly workspaceId: string | null;
      readonly provider: string;
      readonly externalEventId: string;
      readonly eventType: string;
      readonly amount: number;
      readonly currency: string;
      readonly payload: Prisma.InputJsonValue;
    }): Promise<{ readonly duplicate: boolean }> {
      try {
        await prisma.webhookEvent.create({
          data: {
            workspaceId: params.workspaceId,
            provider: params.provider,
            externalEventId: params.externalEventId,
            eventType: params.eventType,
            amount: params.amount,
            currency: params.currency,
            creditsAdded: 0,
            status: WebhookEventStatus.FAILED,
            payload: params.payload,
          },
        });
        return { duplicate: false };
      } catch (err: unknown) {
        if (isPrismaUniqueViolation(err)) {
          return { duplicate: true };
        }
        throw err;
      }
    },

    async recordIgnoredWebhook(params: {
      readonly workspaceId?: string | null;
      readonly provider: string;
      readonly externalEventId: string;
      readonly eventType: string;
      readonly payload: Prisma.InputJsonValue;
    }): Promise<{ readonly duplicate: boolean }> {
      try {
        await prisma.webhookEvent.create({
          data: {
            workspaceId: params.workspaceId ?? null,
            provider: params.provider,
            externalEventId: params.externalEventId,
            eventType: params.eventType,
            status: WebhookEventStatus.IGNORED,
            payload: params.payload,
          },
        });
        return { duplicate: false };
      } catch (err: unknown) {
        if (isPrismaUniqueViolation(err)) {
          return { duplicate: true };
        }
        throw err;
      }
    },

    async listWebhookEventsInWorkspace(params: {
      readonly workspaceId: string;
      readonly page: number;
      readonly limit: number;
    }): Promise<{ readonly items: WebhookEventDto[]; readonly meta: PaginationMeta }> {
      const where: Prisma.WebhookEventWhereInput = {
        workspaceId: params.workspaceId,
      };
      const skip = (params.page - 1) * params.limit;

      const [total, items] = await prisma.$transaction([
        prisma.webhookEvent.count({ where }),
        prisma.webhookEvent.findMany({
          where,
          orderBy: { processedAt: 'desc' },
          skip,
          take: params.limit,
        }),
      ]);

      return {
        items: items.map(toWebhookEventDto),
        meta: buildPaginationMeta(total, params.page, params.limit),
      };
    },

    async listTransactionsInWorkspace(params: {
      readonly workspaceId: string;
      readonly page: number;
      readonly limit: number;
    }): Promise<{ readonly items: CreditTransactionDto[]; readonly meta: PaginationMeta }> {
      const where: Prisma.CreditTransactionWhereInput = {
        workspaceId: params.workspaceId,
      };
      const skip = (params.page - 1) * params.limit;

      const [total, items] = await prisma.$transaction([
        prisma.creditTransaction.count({ where }),
        prisma.creditTransaction.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: params.limit,
        }),
      ]);

      return {
        items: items.map(toCreditTransactionDto),
        meta: buildPaginationMeta(total, params.page, params.limit),
      };
    },

    async listRecentTransactionsInWorkspace(
      workspaceId: string,
      limit = 20,
    ): Promise<CreditTransactionDto[]> {
      const items = await prisma.creditTransaction.findMany({
        where: { workspaceId },
        orderBy: { createdAt: 'desc' },
        take: limit,
      });
      return items.map(toCreditTransactionDto);
    },
  };
}

export type BillingModel = ReturnType<typeof createBillingModel>;

