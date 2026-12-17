import { resolveAuthoritativeUserRole } from '../config/roles';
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
 * - Nonexistent lead -> 404.
 * - ADMIN -> full access to all leads.
 * - PUBLIC -> strictly restricted to leads assigned to their own user ID (403 otherwise).
 */
export function assertLeadAccess(
  lead: LeadWithRelations | null,
  authUser: AuthenticatedUser,
): LeadWithRelations {
  if (!lead) {
    throw ApiError.notFound('Lead not found', 'LEAD_NOT_FOUND');
  }

  if (authUser.role !== 'ADMIN' && lead.assignedToId !== authUser.id) {
    throw ApiError.forbidden(
      'Public users can only access leads assigned to them',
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
  async function verifyPublicAssignee(assigneeId: string): Promise<void> {
    const assignee = await models.user.findActiveById(assigneeId);
    if (!assignee || !assignee.isActive) {
      throw ApiError.badRequest(
        'Assigned user must be an active public account',
        'INVALID_ASSIGNEE',
      );
    }

    const assigneeRole = resolveAuthoritativeUserRole(assignee.email, assignee.role);
    if (assigneeRole !== 'PUBLIC') {
      throw ApiError.badRequest(
        'Leads can only be assigned to active PUBLIC user accounts',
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

      if (authUser.role !== 'ADMIN') {
        if (query.assignedToId && query.assignedToId !== authUser.id) {
          throw ApiError.forbidden(
            'Public users cannot list leads assigned to other users',
            'FORBIDDEN',
          );
        }
        effectiveAssignedToId = authUser.id;
      }

      const result = await models.lead.listInWorkspace({
        ...(authUser.role === 'ADMIN' ? {} : {}),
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
      const lead = await models.lead.findById(leadId);
      const accessibleLead = assertLeadAccess(lead, authUser);
      return toLeadDetailDto(accessibleLead);
    },

    async createLead(
      authUser: AuthenticatedUser,
      body: CreateLeadBody,
    ): Promise<LeadDto> {
      if (authUser.role !== 'ADMIN') {
        throw ApiError.forbidden('Only the administrator can create leads', 'FORBIDDEN');
      }

      if (body.assignedToId) {
        await verifyPublicAssignee(body.assignedToId);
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
      const existing = await models.lead.findById(leadId);
      const accessibleLead = assertLeadAccess(existing, authUser);

      if (authUser.role !== 'ADMIN') {
        if (body.assignedToId !== undefined) {
          throw ApiError.forbidden(
            'Only the administrator can assign or reassign leads',
            'FORBIDDEN',
          );
        }
        if (body.score !== undefined) {
          throw ApiError.forbidden(
            'Public users cannot modify lead audit scores directly',
            'FORBIDDEN',
          );
        }
      } else if (body.assignedToId !== undefined && body.assignedToId !== null) {
        await verifyPublicAssignee(body.assignedToId);
      }

      const updated = await models.lead.updateById(accessibleLead.id, {
        ...(body.companyName !== undefined ? { companyName: body.companyName } : {}),
        ...(body.domain !== undefined ? { domain: body.domain } : {}),
        ...(body.contactEmail !== undefined ? { contactEmail: body.contactEmail } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(authUser.role === 'ADMIN' && body.score !== undefined ? { score: body.score } : {}),
        ...(authUser.role === 'ADMIN' && body.assignedToId !== undefined
          ? { assignedToId: body.assignedToId }
          : {}),
      });

      if (!updated) {
        throw ApiError.notFound('Lead not found', 'LEAD_NOT_FOUND');
      }

      return toLeadDto(updated);
    },

    async assignLead(
      authUser: AuthenticatedUser,
      leadId: string,
      assignedToId: string | null,
    ): Promise<LeadDto> {
      if (authUser.role !== 'ADMIN') {
        throw ApiError.forbidden(
          'Only the administrator can assign or reassign leads',
          'FORBIDDEN',
        );
      }

      const existing = await models.lead.findById(leadId);
      if (!existing) {
        throw ApiError.notFound('Lead not found', 'LEAD_NOT_FOUND');
      }

      if (assignedToId !== null) {
        await verifyPublicAssignee(assignedToId);
      }

      const updated = await models.lead.updateById(existing.id, { assignedToId });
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
        throw ApiError.forbidden('Only the administrator can delete leads', 'FORBIDDEN');
      }

      const deleted = await models.lead.deleteById(leadId);
      if (!deleted) {
        throw ApiError.notFound('Lead not found', 'LEAD_NOT_FOUND');
      }
    },
  };
}

export type LeadService = ReturnType<typeof createLeadService>;
