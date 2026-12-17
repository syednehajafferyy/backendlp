import { LeadStatus } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { DESIGNATED_ADMIN_EMAIL } from '../../src/config/roles';
import type { LeadWithRelations } from '../../src/models';
import { assertLeadAccess } from '../../src/services/lead.service';
import type { AuthenticatedUser } from '../../src/types/express';
import { ApiError } from '../../src/utils/ApiError';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const PUBLIC_1 = '33333333-3333-4333-8333-333333333333';
const PUBLIC_2 = '44444444-4444-4444-8444-444444444444';
const ADMIN_ID = '99999999-9999-4999-8999-999999999999';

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
    assignedToId: PUBLIC_1,
    createdById: ADMIN_ID,
    createdAt: now,
    updatedAt: now,
    assignedTo: null,
    auditReports: [],
    ...overrides,
  };
}

describe('assertLeadAccess (strict ADMIN / PUBLIC lead authorization)', () => {
  it('throws 404 when lead does not exist', () => {
    const admin: AuthenticatedUser = {
      id: ADMIN_ID,
      email: DESIGNATED_ADMIN_EMAIL,
      role: 'ADMIN',
      workspaceId: WS_A,
    };

    try {
      assertLeadAccess(null, admin);
      expect.unreachable('Expected 404');
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(ApiError);
      if (err instanceof ApiError) {
        expect(err.statusCode).toBe(404);
        expect(err.code).toBe('LEAD_NOT_FOUND');
      }
    }
  });

  it('allows the designated ADMIN to access any lead across workspaces', () => {
    const lead = makeLead({ workspaceId: WS_B, assignedToId: PUBLIC_1 });
    const admin: AuthenticatedUser = {
      id: ADMIN_ID,
      email: DESIGNATED_ADMIN_EMAIL,
      role: 'ADMIN',
      workspaceId: WS_A,
    };

    expect(assertLeadAccess(lead, admin).id).toBe(lead.id);
  });

  it('allows an assigned PUBLIC user (even across admin workspace) and throws 403 for unassigned or other PUBLIC users', () => {
    const lead = makeLead({ workspaceId: WS_A, assignedToId: PUBLIC_1 });
    const assignedPublic: AuthenticatedUser = {
      id: PUBLIC_1,
      email: 'alice@example.com',
      role: 'PUBLIC',
      workspaceId: WS_B,
    };
    const otherPublic: AuthenticatedUser = {
      id: PUBLIC_2,
      email: 'bob@example.com',
      role: 'PUBLIC',
      workspaceId: WS_A,
    };

    expect(assertLeadAccess(lead, assignedPublic).id).toBe(lead.id);

    for (const candidate of [
      makeLead({ assignedToId: null }),
      lead,
    ]) {
      try {
        assertLeadAccess(candidate, otherPublic);
        expect.unreachable('Expected ApiError(403)');
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(ApiError);
        if (err instanceof ApiError) {
          expect(err.statusCode).toBe(403);
          expect(err.code).toBe('FORBIDDEN');
        }
      }
    }
  });
});
