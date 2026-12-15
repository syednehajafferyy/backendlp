import {
  toLeadDetailDto,
  toLeadDto,
  type LeadDetailDto,
  type LeadDto,
  type LeadWithRelations,
  type ModelsRegistry,
  type PaginationMeta,
} from '../models';
import type {
  CreateLeadBody,
  ListLeadsQuery,
  UpdateLeadBody,
} from '../schemas/lead.schema';
import type { AuthenticatedUser } from '../types/express';
import { ApiError } from '../utils/ApiError';

/**
 * Shared authorization check for lead access across CRUD, Audit Engine, and Email services.
 * - Cross-workspace or nonexistent lead -> 404 (prevents cross-tenant ID enumeration).
 * - AGENT accessing an unassigned lead inside their own workspace -> 403 Forbidden.
 */
export function assertLeadAccess(
  lead: LeadWithRelations | null,
  authUser: AuthenticatedUser,
): LeadWithRelations {
  if (!lead || lead.workspaceId !== authUser.workspaceId) {
    throw ApiError.notFound('Lead not found', 'LEAD_NOT_FOUND');
  }

  if (authUser.role === 'AGENT' && lead.assignedToId !== authUser.id) {
    throw ApiError.forbidden(
      'Agents can only access leads assigned to them',
      'FORBIDDEN',
    );
  }

  return lead;
}

export interface PaginatedLeadsResult {
  readonly data: LeadDto[];
  readonly meta: PaginationMeta;
}

export function createLeadService(models: ModelsRegistry) {
  async function verifyAssigneeInWorkspace(
    assigneeId: string,
    workspaceId: string,
  ): Promise<void> {
    const assignee = await models.user.findByIdInWorkspace(assigneeId, workspaceId);
    if (!assignee || !assignee.isActive) {
      throw ApiError.badRequest(
        'Assigned user must be an active member of your workspace',
        'INVALID_ASSIGNEE',
      );
    }
  }

  return {
    async listLeads(
      authUser: AuthenticatedUser,
      query: ListLeadsQuery,
    ): Promise<PaginatedLeadsResult> {
      let effectiveAssignedToId: string | undefined = query.assignedToId;

      if (authUser.role === 'AGENT') {
        if (query.assignedToId && query.assignedToId !== authUser.id) {
          throw ApiError.forbidden(
            'Agents cannot list leads assigned to other team members',
            'FORBIDDEN',
          );
        }
        effectiveAssignedToId = authUser.id;
      }

      const result = await models.lead.listInWorkspace({
        workspaceId: authUser.workspaceId,
        assignedToId: effectiveAssignedToId,
        page: query.page,
        limit: query.limit,
        status: query.status,
        minScore: query.minScore,
        search: query.search,
        sortBy: query.sortBy,
        sortOrder: query.sortOrder,
      });

      return {
        data: result.items.map(toLeadDto),
        meta: result.meta,
      };
    },

    async getLeadById(
      authUser: AuthenticatedUser,
      leadId: string,
    ): Promise<LeadDetailDto> {
      const lead = await models.lead.findByIdInWorkspace(leadId, authUser.workspaceId);
      const accessibleLead = assertLeadAccess(lead, authUser);
      return toLeadDetailDto(accessibleLead);
    },

    async createLead(
      authUser: AuthenticatedUser,
      body: CreateLeadBody,
    ): Promise<LeadDto> {
      if (authUser.role !== 'ADMIN' && authUser.role !== 'MANAGER') {
        throw ApiError.forbidden('Only ADMIN or MANAGER can create leads', 'FORBIDDEN');
      }

      if (body.assignedToId) {
        await verifyAssigneeInWorkspace(body.assignedToId, authUser.workspaceId);
      }

      const created = await models.lead.createInWorkspace({
        workspaceId: authUser.workspaceId,
        companyName: body.companyName,
        domain: body.domain,
        contactEmail: body.contactEmail,
        assignedToId: body.assignedToId ?? null,
        createdById: authUser.id,
      });

      return toLeadDto(created);
    },

    async updateLead(
      authUser: AuthenticatedUser,
      leadId: string,
      body: UpdateLeadBody,
    ): Promise<LeadDto> {
      if (authUser.role !== 'ADMIN' && authUser.role !== 'MANAGER') {
        throw ApiError.forbidden('Only ADMIN or MANAGER can update leads', 'FORBIDDEN');
      }

      const existing = await models.lead.findByIdInWorkspace(leadId, authUser.workspaceId);
      if (!existing) {
        throw ApiError.notFound('Lead not found', 'LEAD_NOT_FOUND');
      }

      if (body.assignedToId !== undefined && body.assignedToId !== null) {
        await verifyAssigneeInWorkspace(body.assignedToId, authUser.workspaceId);
      }

      const updated = await models.lead.updateInWorkspace(leadId, authUser.workspaceId, {
        ...(body.companyName !== undefined ? { companyName: body.companyName } : {}),
        ...(body.domain !== undefined ? { domain: body.domain } : {}),
        ...(body.contactEmail !== undefined ? { contactEmail: body.contactEmail } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.score !== undefined ? { score: body.score } : {}),
        ...(body.assignedToId !== undefined ? { assignedToId: body.assignedToId } : {}),
      });

      if (!updated) {
        throw ApiError.notFound('Lead not found', 'LEAD_NOT_FOUND');
      }

      return toLeadDto(updated);
    },

    async deleteLead(
      authUser: AuthenticatedUser,
      leadId: string,
    ): Promise<void> {
      if (authUser.role !== 'ADMIN') {
        throw ApiError.forbidden('Only ADMIN can delete leads', 'FORBIDDEN');
      }

      const deleted = await models.lead.deleteInWorkspace(leadId, authUser.workspaceId);
      if (!deleted) {
        throw ApiError.notFound('Lead not found', 'LEAD_NOT_FOUND');
      }
    },
  };
}

export type LeadService = ReturnType<typeof createLeadService>;

