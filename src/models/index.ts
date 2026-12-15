import type { PrismaClient } from '@prisma/client';
import { createAuditReportModel, type AuditReportModel } from './auditReport.model';
import { createBillingModel, type BillingModel } from './billing.model';
import { createLeadModel, type LeadModel } from './lead.model';
import { createRefreshTokenModel, type RefreshTokenModel } from './refreshToken.model';
import { createUserModel, type UserModel } from './user.model';
import { createWorkspaceModel, type WorkspaceModel } from './workspace.model';

export interface ModelsRegistry {
  readonly workspace: WorkspaceModel;
  readonly user: UserModel;
  readonly refreshToken: RefreshTokenModel;
  readonly lead: LeadModel;
  readonly auditReport: AuditReportModel;
  readonly billing: BillingModel;
}

export function createModels(prisma: PrismaClient): ModelsRegistry {
  return {
    workspace: createWorkspaceModel(prisma),
    user: createUserModel(prisma),
    refreshToken: createRefreshTokenModel(prisma),
    lead: createLeadModel(prisma),
    auditReport: createAuditReportModel(prisma),
    billing: createBillingModel(prisma),
  };
}

export * from './workspace.model';
export * from './user.model';
export * from './refreshToken.model';
export * from './lead.model';
export * from './auditReport.model';
export * from './billing.model';

