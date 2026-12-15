import { LeadStatus } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import type { LeadWithRelations } from '../../src/models';
import { assertLeadAccess } from '../../src/services/lead.service';
import type { AuthenticatedUser } from '../../src/types/express';
import { ApiError } from '../../src/utils/ApiError';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const AGENT_1 = '33333333-3333-4333-8333-333333333333';
const AGENT_2 = '44444444-4444-4444-8444-444444444444';

function makeLead(overrides: Partial<LeadWithRelations> = {}): LeadWithRelations {
  const now = new Date();
  return {
    id: '55555555-5555-4555-8555-555555555555',
    workspaceId: WS_A,
    companyName: 'Acme Academy',
    domain: 'acme-school.org',
    contactEmail: 'it@acme-school.org',
    status: LeadStatus.NEW,
    score: 0,
    assignedToId: AGENT_1,
    createdById: AGENT_2,
    createdAt: now,
    updatedAt: now,
    assignedTo: null,
    auditReports: [],
    ...overrides,
  };
}

describe('assertLeadAccess (workspace and agent authorization guard)', () => {
  it('throws 404 when lead is null or belongs to another workspace', () => {
    const adminA: AuthenticatedUser = {
      id: AGENT_2,
      email: 'admin@a.test',
      role: 'ADMIN',
      workspaceId: WS_A,
    };

    expect(() => assertLeadAccess(null, adminA)).toThrowError(ApiError);
    try {
      assertLeadAccess(makeLead({ workspaceId: WS_B }), adminA);
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(ApiError);
      if (err instanceof ApiError) {
        expect(err.statusCode).toBe(404);
        expect(err.code).toBe('LEAD_NOT_FOUND');
      }
    }
  });

  it('allows ADMIN and MANAGER to access any lead within their workspace', () => {
    const lead = makeLead({ assignedToId: AGENT_1 });
    const manager: AuthenticatedUser = {
      id: AGENT_2,
      email: 'mgr@a.test',
      role: 'MANAGER',
      workspaceId: WS_A,
    };

    expect(assertLeadAccess(lead, manager).id).toBe(lead.id);
  });

  it('allows assigned AGENT and throws 403 for unassigned AGENT in same workspace', () => {
    const lead = makeLead({ assignedToId: AGENT_1 });
    const assignedAgent: AuthenticatedUser = {
      id: AGENT_1,
      email: 'a1@a.test',
      role: 'AGENT',
      workspaceId: WS_A,
    };
    const otherAgent: AuthenticatedUser = {
      id: AGENT_2,
      email: 'a2@a.test',
      role: 'AGENT',
      workspaceId: WS_A,
    };

    expect(assertLeadAccess(lead, assignedAgent).id).toBe(lead.id);

    try {
      assertLeadAccess(lead, otherAgent);
      expect.unreachable('Expected ApiError(403)');
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(ApiError);
      if (err instanceof ApiError) {
        expect(err.statusCode).toBe(403);
        expect(err.code).toBe('FORBIDDEN');
      }
    }
  });
});

