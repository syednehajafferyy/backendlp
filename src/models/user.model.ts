import {
  CreditTransactionReason,
  PlanTier,
  type PrismaClient,
  type User,
  type UserRole,
  type Workspace,
} from '@prisma/client';
import { resolveAuthoritativeUserRole } from '../config/roles';

export interface PublicUserDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly email: string;
  readonly role: UserRole;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type PublicUserRecord = Pick<
  User,
  'id' | 'workspaceId' | 'name' | 'email' | 'role' | 'isActive' | 'createdAt' | 'updatedAt'
>;

export const PUBLIC_USER_SELECT = {
  id: true,
  workspaceId: true,
  name: true,
  email: true,
  role: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * Explicitly constructs a safe user DTO, guaranteeing `passwordHash` can never leak.
 */
export function toPublicUserDto(user: PublicUserRecord): PublicUserDto {
  return {
    id: user.id,
    workspaceId: user.workspaceId,
    name: user.name,
    email: user.email,
    role: resolveAuthoritativeUserRole(user.email, user.role),
    isActive: user.isActive,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

export interface UserWithWorkspace {
  readonly user: User;
  readonly workspace: Workspace;
}

export function createUserModel(prisma: PrismaClient) {
  return {
    async findByEmailWithWorkspace(email: string): Promise<UserWithWorkspace | null> {
      const record = await prisma.user.findUnique({
        where: { email: email.toLowerCase().trim() },
        include: { workspace: true },
      });
      if (!record) return null;
      const { workspace, ...user } = record;
      return { user, workspace };
    },

    async findPublicById(id: string): Promise<PublicUserRecord | null> {
      return prisma.user.findUnique({
        where: { id },
        select: PUBLIC_USER_SELECT,
      });
    },

    async findByIdWithWorkspace(id: string): Promise<UserWithWorkspace | null> {
      const record = await prisma.user.findUnique({
        where: { id },
        include: { workspace: true },
      });
      if (!record) return null;
      const { workspace, ...user } = record;
      return { user, workspace };
    },

    async findByIdInWorkspace(
      id: string,
      workspaceId: string,
    ): Promise<PublicUserRecord | null> {
      return prisma.user.findFirst({
        where: { id, workspaceId },
        select: PUBLIC_USER_SELECT,
      });
    },

    async listInWorkspace(workspaceId: string): Promise<PublicUserRecord[]> {
      return prisma.user.findMany({
        where: { workspaceId, isActive: true },
        select: PUBLIC_USER_SELECT,
        orderBy: [{ role: 'asc' }, { name: 'asc' }],
      });
    },

    async listAllActive(): Promise<PublicUserRecord[]> {
      return prisma.user.findMany({
        where: { isActive: true },
        select: PUBLIC_USER_SELECT,
        orderBy: [{ role: 'asc' }, { name: 'asc' }],
      });
    },

    async findActiveById(id: string): Promise<PublicUserRecord | null> {
      return prisma.user.findFirst({
        where: { id, isActive: true },
        select: PUBLIC_USER_SELECT,
      });
    },

    async createInWorkspace(params: {
      readonly workspaceId: string;
      readonly name: string;
      readonly email: string;
      readonly passwordHash: string;
      readonly role: UserRole;
    }): Promise<PublicUserRecord> {
      return prisma.user.create({
        data: {
          workspaceId: params.workspaceId,
          name: params.name,
          email: params.email.toLowerCase().trim(),
          passwordHash: params.passwordHash,
          role: params.role,
          isActive: true,
        },
        select: PUBLIC_USER_SELECT,
      });
    },

    async updateById(
      id: string,
      data: {
        readonly name?: string;
        readonly email?: string;
        readonly passwordHash?: string;
      },
    ): Promise<PublicUserRecord> {
      return prisma.user.update({
        where: { id },
        data: {
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.email !== undefined ? { email: data.email.toLowerCase().trim() } : {}),
          ...(data.passwordHash !== undefined ? { passwordHash: data.passwordHash } : {}),
        },
        select: PUBLIC_USER_SELECT,
      });
    },

    /**
     * Safely removes a PUBLIC user without losing any preserved leads or audit reports:
     * - Reassigns any leads created by this user to `fallbackCreatorId` (Lead.createdBy is Restrict)
     * - Unassigns any leads currently assigned to this user
     * - Revokes/removes refresh tokens and deletes the user record
     * - Cleans up the user's workspace ONLY if it has zero remaining users, leads, audits, and webhooks
     */
    async deletePublicUserSafely(params: {
      readonly userId: string;
      readonly fallbackCreatorId: string;
    }): Promise<void> {
      await prisma.$transaction(async (tx) => {
        const target = await tx.user.findUnique({
          where: { id: params.userId },
          select: { id: true, workspaceId: true },
        });
        if (!target) {
          return;
        }

        await tx.lead.updateMany({
          where: { createdById: params.userId },
          data: { createdById: params.fallbackCreatorId },
        });

        await tx.lead.updateMany({
          where: { assignedToId: params.userId },
          data: { assignedToId: null },
        });

        await tx.refreshToken.deleteMany({
          where: { userId: params.userId },
        });

        await tx.user.delete({
          where: { id: params.userId },
        });

        const [remUsers, remLeads, remAudits, remWebhooks] = await Promise.all([
          tx.user.count({ where: { workspaceId: target.workspaceId } }),
          tx.lead.count({ where: { workspaceId: target.workspaceId } }),
          tx.auditReport.count({ where: { workspaceId: target.workspaceId } }),
          tx.webhookEvent.count({ where: { workspaceId: target.workspaceId } }),
        ]);

        if (remUsers === 0 && remLeads === 0 && remAudits === 0 && remWebhooks === 0) {
          await tx.creditTransaction.deleteMany({
            where: { workspaceId: target.workspaceId },
          });
          await tx.workspace.delete({
            where: { id: target.workspaceId },
          });
        }
      });
    },

    /**
     * Registers a new workspace (with starter audit credits) and its initial ADMIN user atomically.
     */
    async createWorkspaceAndAdmin(params: {
      readonly workspaceName: string;
      readonly workspaceSlug: string;
      readonly starterCredits: number;
      readonly name: string;
      readonly email: string;
      readonly passwordHash: string;
      readonly role: UserRole;
    }): Promise<UserWithWorkspace> {
      return prisma.$transaction(async (tx) => {
        const workspace = await tx.workspace.create({
          data: {
            name: params.workspaceName,
            slug: params.workspaceSlug,
            auditCredits: params.starterCredits,
            planTier: PlanTier.STARTER,
          },
        });

        const user = await tx.user.create({
          data: {
            workspaceId: workspace.id,
            name: params.name,
            email: params.email.toLowerCase().trim(),
            passwordHash: params.passwordHash,
            role: params.role,
            isActive: true,
          },
        });

        await tx.creditTransaction.create({
          data: {
            workspaceId: workspace.id,
            userId: user.id,
            delta: params.starterCredits,
            reason: CreditTransactionReason.STARTER_GRANT,
            referenceId: 'workspace-registration',
          },
        });

        return { user, workspace };
      });
    },
  };
}

export type UserModel = ReturnType<typeof createUserModel>;

