import {
  CreditTransactionReason,
  type PlanTier,
  type PrismaClient,
  type Workspace,
} from '@prisma/client';

export interface WorkspaceDto {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly auditCredits: number;
  readonly planTier: PlanTier;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function toWorkspaceDto(workspace: Workspace): WorkspaceDto {
  return {
    id: workspace.id,
    name: workspace.name,
    slug: workspace.slug,
    auditCredits: workspace.auditCredits,
    planTier: workspace.planTier,
    createdAt: workspace.createdAt.toISOString(),
    updatedAt: workspace.updatedAt.toISOString(),
  };
}

export interface AtomicCreditDeductionResult {
  readonly deducted: boolean;
  readonly remainingCredits: number;
}

export function createWorkspaceModel(prisma: PrismaClient) {
  return {
    async findById(id: string): Promise<Workspace | null> {
      return prisma.workspace.findUnique({ where: { id } });
    },

    async findBySlug(slug: string): Promise<Workspace | null> {
      return prisma.workspace.findUnique({ where: { slug } });
    },

    /**
     * Atomically deducts `amount` credits ONLY when `auditCredits >= amount`,
     * preventing concurrent double-spend race conditions.
     */
    async deductCreditsAtomically(params: {
      readonly workspaceId: string;
      readonly userId: string;
      readonly amount: number;
      readonly referenceId: string;
    }): Promise<AtomicCreditDeductionResult> {
      return prisma.$transaction(async (tx) => {
        const updated = await tx.workspace.updateMany({
          where: {
            id: params.workspaceId,
            auditCredits: { gte: params.amount },
          },
          data: {
            auditCredits: { decrement: params.amount },
          },
        });

        const current = await tx.workspace.findUnique({
          where: { id: params.workspaceId },
          select: { auditCredits: true },
        });

        if (updated.count === 0) {
          return {
            deducted: false,
            remainingCredits: current?.auditCredits ?? 0,
          };
        }

        await tx.creditTransaction.create({
          data: {
            workspaceId: params.workspaceId,
            userId: params.userId,
            delta: -params.amount,
            reason: CreditTransactionReason.AUDIT_EXECUTION,
            referenceId: params.referenceId,
          },
        });

        return {
          deducted: true,
          remainingCredits: current?.auditCredits ?? 0,
        };
      });
    },

    /**
     * Compensating atomic refund used when an upstream audit provider fails (e.g., 502).
     */
    async refundCreditsAtomically(params: {
      readonly workspaceId: string;
      readonly userId: string;
      readonly amount: number;
      readonly referenceId: string;
    }): Promise<number> {
      return prisma.$transaction(async (tx) => {
        const updated = await tx.workspace.update({
          where: { id: params.workspaceId },
          data: { auditCredits: { increment: params.amount } },
          select: { auditCredits: true },
        });

        await tx.creditTransaction.create({
          data: {
            workspaceId: params.workspaceId,
            userId: params.userId,
            delta: params.amount,
            reason: CreditTransactionReason.AUDIT_REFUND,
            referenceId: params.referenceId,
          },
        });

        return updated.auditCredits;
      });
    },

    /**
     * ADMIN-only manual workspace quota/credit override recorded in the audit ledger.
     */
    async overrideCredits(params: {
      readonly workspaceId: string;
      readonly adminUserId: string;
      readonly newCredits: number;
      readonly planTier?: PlanTier;
      readonly reasonNote?: string;
    }): Promise<Workspace> {
      return prisma.$transaction(async (tx) => {
        const existing = await tx.workspace.findUniqueOrThrow({
          where: { id: params.workspaceId },
        });

        const delta = params.newCredits - existing.auditCredits;
        const updated = await tx.workspace.update({
          where: { id: params.workspaceId },
          data: {
            auditCredits: params.newCredits,
            ...(params.planTier ? { planTier: params.planTier } : {}),
          },
        });

        await tx.creditTransaction.create({
          data: {
            workspaceId: params.workspaceId,
            userId: params.adminUserId,
            delta,
            reason: CreditTransactionReason.ADMIN_OVERRIDE,
            referenceId: params.reasonNote ?? 'admin-quota-override',
          },
        });

        return updated;
      });
    },
  };
}

export type WorkspaceModel = ReturnType<typeof createWorkspaceModel>;

