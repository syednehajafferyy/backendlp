import {
  LeadStatus,
  type AuditReport,
  type Prisma,
  type PrismaClient,
} from '@prisma/client';
import {
  toAuditReportSummaryDto,
  type AuditReportSummaryDto,
} from './lead.model';

export interface SaveAuditReportParams {
  readonly leadId: string;
  readonly workspaceId: string;
  readonly performanceScore: number;
  readonly seoScore: number;
  readonly sslValid: boolean;
  readonly httpStatus: number | null;
  readonly responseTimeMs: number;
  readonly fromCache: boolean;
  readonly opportunityScore: number;
  readonly rawPayload: Prisma.InputJsonValue;
}

export function createAuditReportModel(prisma: PrismaClient) {
  return {
    async createAndUpdateLead(params: SaveAuditReportParams): Promise<AuditReport> {
      return prisma.$transaction(async (tx) => {
        const report = await tx.auditReport.create({
          data: {
            leadId: params.leadId,
            workspaceId: params.workspaceId,
            performanceScore: params.performanceScore,
            seoScore: params.seoScore,
            sslValid: params.sslValid,
            httpStatus: params.httpStatus,
            responseTimeMs: params.responseTimeMs,
            fromCache: params.fromCache,
            rawPayload: params.rawPayload,
          },
        });

        await tx.lead.update({
          where: { id: params.leadId },
          data: {
            score: params.opportunityScore,
            status: LeadStatus.AUDITED,
          },
        });

        return report;
      });
    },

    async findLatestByLeadInWorkspace(
      leadId: string,
      workspaceId: string,
    ): Promise<AuditReport | null> {
      return prisma.auditReport.findFirst({
        where: { leadId, workspaceId },
        orderBy: { executedAt: 'desc' },
      });
    },

    async listByLeadInWorkspace(
      leadId: string,
      workspaceId: string,
      limit = 10,
    ): Promise<AuditReportSummaryDto[]> {
      const reports = await prisma.auditReport.findMany({
        where: { leadId, workspaceId },
        orderBy: { executedAt: 'desc' },
        take: limit,
      });
      return reports.map(toAuditReportSummaryDto);
    },
  };
}

export type AuditReportModel = ReturnType<typeof createAuditReportModel>;

