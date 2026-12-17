import type {
  AuditReport,
  Lead,
  LeadStatus,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import {
  PUBLIC_USER_SELECT,
  toPublicUserDto,
  type PublicUserDto,
  type PublicUserRecord,
} from './user.model';

export interface AuditReportSummaryDto {
  readonly id: string;
  readonly leadId: string;
  readonly performanceScore: number;
  readonly seoScore: number;
  readonly sslValid: boolean;
  readonly httpStatus: number | null;
  readonly responseTimeMs: number;
  readonly fromCache: boolean;
  readonly rawPayload: Prisma.JsonValue;
  readonly executedAt: string;
}

export interface LeadDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly companyName: string;
  readonly domain: string;
  readonly contactEmail: string;
  readonly status: LeadStatus;
  readonly score: number;
  readonly assignedToId: string | null;
  readonly createdById: string;
  readonly assignedTo: PublicUserDto | null;
  readonly latestAudit: AuditReportSummaryDto | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LeadDetailDto extends LeadDto {
  readonly auditReports: AuditReportSummaryDto[];
}

export interface PaginationMeta {
  readonly total: number;
  readonly page: number;
  readonly limit: number;
  readonly totalPages: number;
}

export type LeadSortField = 'createdAt' | 'updatedAt' | 'score' | 'companyName' | 'status';
export type SortOrder = 'asc' | 'desc';

export interface LeadListFilters {
  readonly workspaceId?: string;
  readonly assignedToId?: string;
  readonly page: number;
  readonly limit: number;
  readonly status?: LeadStatus;
  readonly minScore?: number;
  readonly search?: string;
  readonly sortBy: LeadSortField;
  readonly sortOrder: SortOrder;
}

export type LeadWithRelations = Lead & {
  readonly assignedTo: PublicUserRecord | null;
  readonly auditReports: AuditReport[];
};

export function toAuditReportSummaryDto(report: AuditReport): AuditReportSummaryDto {
  return {
    id: report.id,
    leadId: report.leadId,
    performanceScore: report.performanceScore,
    seoScore: report.seoScore,
    sslValid: report.sslValid,
    httpStatus: report.httpStatus,
    responseTimeMs: report.responseTimeMs,
    fromCache: report.fromCache,
    rawPayload: report.rawPayload,
    executedAt: report.executedAt.toISOString(),
  };
}

export function toLeadDto(lead: LeadWithRelations): LeadDto {
  const latestReport = lead.auditReports[0] ?? null;
  return {
    id: lead.id,
    workspaceId: lead.workspaceId,
    companyName: lead.companyName,
    domain: lead.domain,
    contactEmail: lead.contactEmail,
    status: lead.status,
    score: lead.score,
    assignedToId: lead.assignedToId,
    createdById: lead.createdById,
    assignedTo: lead.assignedTo ? toPublicUserDto(lead.assignedTo) : null,
    latestAudit: latestReport ? toAuditReportSummaryDto(latestReport) : null,
    createdAt: lead.createdAt.toISOString(),
    updatedAt: lead.updatedAt.toISOString(),
  };
}

export function toLeadDetailDto(lead: LeadWithRelations): LeadDetailDto {
  return {
    ...toLeadDto(lead),
    auditReports: lead.auditReports.map(toAuditReportSummaryDto),
  };
}

export function buildPaginationMeta(
  total: number,
  page: number,
  limit: number,
): PaginationMeta {
  return {
    total,
    page,
    limit,
    totalPages: total === 0 ? 0 : Math.ceil(total / limit),
  };
}

const LEAD_INCLUDE = {
  assignedTo: { select: PUBLIC_USER_SELECT },
  auditReports: {
    orderBy: { executedAt: 'desc' as const },
    take: 1,
  },
} as const;

export function createLeadModel(prisma: PrismaClient) {
  return {
    async listInWorkspace(
      filters: LeadListFilters,
    ): Promise<{ readonly items: LeadWithRelations[]; readonly meta: PaginationMeta }> {
      const where: Prisma.LeadWhereInput = {
        ...(filters.workspaceId ? { workspaceId: filters.workspaceId } : {}),
        ...(filters.assignedToId ? { assignedToId: filters.assignedToId } : {}),
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.minScore !== undefined ? { score: { gte: filters.minScore } } : {}),
        ...(filters.search
          ? {
              OR: [
                { companyName: { contains: filters.search, mode: 'insensitive' } },
                { domain: { contains: filters.search, mode: 'insensitive' } },
                { contactEmail: { contains: filters.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      };

      const orderBy: Prisma.LeadOrderByWithRelationInput[] = [
        { [filters.sortBy]: filters.sortOrder },
        { createdAt: 'desc' },
        { id: 'asc' },
      ];

      const skip = (filters.page - 1) * filters.limit;

      const [total, items] = await prisma.$transaction([
        prisma.lead.count({ where }),
        prisma.lead.findMany({
          where,
          include: LEAD_INCLUDE,
          orderBy,
          skip,
          take: filters.limit,
        }),
      ]);

      return {
        items,
        meta: buildPaginationMeta(total, filters.page, filters.limit),
      };
    },

    async findById(id: string): Promise<LeadWithRelations | null> {
      return prisma.lead.findUnique({
        where: { id },
        include: {
          assignedTo: { select: PUBLIC_USER_SELECT },
          auditReports: {
            orderBy: { executedAt: 'desc' },
            take: 10,
          },
        },
      });
    },

    async findByIdInWorkspace(
      id: string,
      workspaceId: string,
    ): Promise<LeadWithRelations | null> {
      return prisma.lead.findFirst({
        where: { id, workspaceId },
        include: {
          assignedTo: { select: PUBLIC_USER_SELECT },
          auditReports: {
            orderBy: { executedAt: 'desc' },
            take: 10,
          },
        },
      });
    },

    async createInWorkspace(data: {
      readonly workspaceId: string;
      readonly companyName: string;
      readonly domain: string;
      readonly contactEmail: string;
      readonly assignedToId?: string | null;
      readonly createdById: string;
    }): Promise<LeadWithRelations> {
      return prisma.lead.create({
        data: {
          workspaceId: data.workspaceId,
          companyName: data.companyName,
          domain: data.domain,
          contactEmail: data.contactEmail,
          assignedToId: data.assignedToId ?? null,
          createdById: data.createdById,
        },
        include: LEAD_INCLUDE,
      });
    },

    async updateById(
      id: string,
      data: {
        readonly companyName?: string;
        readonly domain?: string;
        readonly contactEmail?: string;
        readonly status?: LeadStatus;
        readonly score?: number;
        readonly assignedToId?: string | null;
      },
    ): Promise<LeadWithRelations | null> {
      const existing = await prisma.lead.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!existing) return null;

      return prisma.lead.update({
        where: { id: existing.id },
        data,
        include: LEAD_INCLUDE,
      });
    },

    async updateInWorkspace(
      id: string,
      workspaceId: string,
      data: {
        readonly companyName?: string;
        readonly domain?: string;
        readonly contactEmail?: string;
        readonly status?: LeadStatus;
        readonly score?: number;
        readonly assignedToId?: string | null;
      },
    ): Promise<LeadWithRelations | null> {
      const existing = await prisma.lead.findFirst({
        where: { id, workspaceId },
        select: { id: true },
      });
      if (!existing) return null;

      return prisma.lead.update({
        where: { id: existing.id },
        data,
        include: LEAD_INCLUDE,
      });
    },

    async deleteById(id: string): Promise<boolean> {
      const deleted = await prisma.lead.deleteMany({
        where: { id },
      });
      return deleted.count > 0;
    },

    async deleteInWorkspace(id: string, workspaceId: string): Promise<boolean> {
      const deleted = await prisma.lead.deleteMany({
        where: { id, workspaceId },
      });
      return deleted.count > 0;
    },
  };
}

export type LeadModel = ReturnType<typeof createLeadModel>;

