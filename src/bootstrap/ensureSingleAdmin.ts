import 'dotenv/config';
import { CreditTransactionReason, PlanTier, PrismaClient, UserRole } from '@prisma/client';
import {
  DESIGNATED_ADMIN_DISPLAY_NAME,
  DESIGNATED_ADMIN_EMAIL,
  getDesignatedAdminPasswordHash,
} from '../config/roles';

export interface EnsureSingleAdminResult {
  readonly adminId: string;
  readonly adminEmail: string;
  readonly created: boolean;
  readonly totalUsers: number;
  readonly totalAdmins: number;
  readonly totalPublicUsers: number;
}

/**
 * Idempotent single-admin synchronization routine.
 * Safe to run multiple times against local or production PostgreSQL:
 * - Preserves all existing users, leads, lead assignments, and unrelated passwords.
 * - Demotes any non-designated admin rows to PUBLIC.
 * - Promotes or creates the single designated ADMIN account using a 12-round bcrypt hash.
 */
export async function ensureSingleAdminAccount(
  prisma: PrismaClient,
): Promise<EnsureSingleAdminResult> {
  const passwordHash = getDesignatedAdminPasswordHash();

  return prisma.$transaction(async (tx) => {
    // 1. Guarantee no non-designated account can ever remain ADMIN
    await tx.user.updateMany({
      where: {
        role: UserRole.ADMIN,
        NOT: {
          email: {
            equals: DESIGNATED_ADMIN_EMAIL,
            mode: 'insensitive',
          },
        },
      },
      data: {
        role: UserRole.PUBLIC,
      },
    });

    // 2. Locate existing designated admin account (case-insensitive) without creating duplicates
    const existingAdmin = await tx.user.findFirst({
      where: {
        email: {
          equals: DESIGNATED_ADMIN_EMAIL,
          mode: 'insensitive',
        },
      },
    });

    let adminId: string;
    let created = false;

    if (existingAdmin) {
      const updated = await tx.user.update({
        where: { id: existingAdmin.id },
        data: {
          name: DESIGNATED_ADMIN_DISPLAY_NAME,
          email: DESIGNATED_ADMIN_EMAIL,
          role: UserRole.ADMIN,
          isActive: true,
          passwordHash,
        },
      });
      adminId = updated.id;
    } else {
      // Attach to primary existing workspace if present, otherwise create LeadPulse Admin Workspace
      let workspace = await tx.workspace.findFirst({
        orderBy: { createdAt: 'asc' },
      });

      if (!workspace) {
        workspace = await tx.workspace.create({
          data: {
            name: 'LeadPulse Admin Workspace',
            slug: 'leadpulse-admin-workspace',
            auditCredits: 100,
            planTier: PlanTier.ENTERPRISE,
          },
        });

        await tx.creditTransaction.create({
          data: {
            workspaceId: workspace.id,
            delta: 100,
            reason: CreditTransactionReason.STARTER_GRANT,
            referenceId: 'designated-admin-bootstrap',
          },
        });
      }

      const inserted = await tx.user.create({
        data: {
          workspaceId: workspace.id,
          name: DESIGNATED_ADMIN_DISPLAY_NAME,
          email: DESIGNATED_ADMIN_EMAIL,
          passwordHash,
          role: UserRole.ADMIN,
          isActive: true,
        },
      });
      adminId = inserted.id;
      created = true;
    }

    const [totalUsers, totalAdmins, totalPublicUsers] = await Promise.all([
      tx.user.count(),
      tx.user.count({ where: { role: UserRole.ADMIN } }),
      tx.user.count({ where: { role: UserRole.PUBLIC } }),
    ]);

    if (totalAdmins !== 1) {
      throw new Error(
        `Single-admin invariant violated after migration: expected 1 ADMIN, found ${totalAdmins}`,
      );
    }

    return {
      adminId,
      adminEmail: DESIGNATED_ADMIN_EMAIL,
      created,
      totalUsers,
      totalAdmins,
      totalPublicUsers,
    };
  });
}

export async function runEnsureSingleAdminCli(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    const result = await ensureSingleAdminAccount(prisma);
    console.log(
      `[ensure-single-admin] OK — admin=${result.adminEmail} (created=${result.created}), totalUsers=${result.totalUsers}, admins=${result.totalAdmins}, publicUsers=${result.totalPublicUsers}`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

const argvScript = (process.argv[1] ?? '').replace(/\\/g, '/');
if (require.main === module || argvScript.endsWith('ensureSingleAdmin.js') || argvScript.endsWith('ensureSingleAdmin.ts')) {
  runEnsureSingleAdminCli().catch((err: unknown) => {
    console.error('[ensure-single-admin] Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
