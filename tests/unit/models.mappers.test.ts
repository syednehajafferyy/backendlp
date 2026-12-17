import {
  CreditTransactionReason,
  LeadStatus,
  PlanTier,
  UserRole,
  WebhookEventStatus,
  type User,
} from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { DESIGNATED_ADMIN_EMAIL } from '../../src/config/roles';
import {
  buildPaginationMeta,
  toCreditTransactionDto,
  toLeadDto,
  toPublicUserDto,
  toWebhookEventDto,
  toWorkspaceDto,
  type LeadWithRelations,
} from '../../src/models';

describe('Model DTO mappers and pagination helpers', () => {
  const now = new Date('2026-12-09T10:00:00.000Z');

  it('strips passwordHash completely in toPublicUserDto', () => {
    const fullUser: User = {
      id: '11111111-1111-4111-8111-111111111111',
      workspaceId: '22222222-2222-4222-8222-222222222222',
      name: 'Admin User',
      email: DESIGNATED_ADMIN_EMAIL,
      passwordHash: '$2a$12$never_leak_this_hash',
      role: UserRole.ADMIN,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };

    const dto = toPublicUserDto(fullUser);
    expect(dto).toEqual({
      id: fullUser.id,
      workspaceId: fullUser.workspaceId,
      name: 'Admin User',
      email: DESIGNATED_ADMIN_EMAIL,
      role: UserRole.ADMIN,
      isActive: true,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    expect('passwordHash' in dto).toBe(false);
    expect(JSON.stringify(dto)).not.toContain('never_leak_this_hash');
  });

  it('maps Workspace, Lead with latest audit, WebhookEvent, and CreditTransaction cleanly', () => {
    const wsDto = toWorkspaceDto({
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Demo Agency',
      slug: 'demo-agency',
      auditCredits: 25,
      planTier: PlanTier.PRO,
      createdAt: now,
      updatedAt: now,
    });
    expect(wsDto.auditCredits).toBe(25);
    expect(wsDto.planTier).toBe(PlanTier.PRO);

    const leadRecord: LeadWithRelations = {
      id: '33333333-3333-4333-8333-333333333333',
      workspaceId: wsDto.id,
      companyName: 'Acme Academy',
      domain: 'acme-school.org',
      contactEmail: 'it@acme-school.org',
      status: LeadStatus.AUDITED,
      score: 74,
      assignedToId: null,
      createdById: '11111111-1111-4111-8111-111111111111',
      createdAt: now,
      updatedAt: now,
      assignedTo: null,
      auditReports: [
        {
          id: '44444444-4444-4444-8444-444444444444',
          leadId: '33333333-3333-4333-8333-333333333333',
          workspaceId: wsDto.id,
          performanceScore: 42,
          seoScore: 58,
          sslValid: true,
          httpStatus: 200,
          responseTimeMs: 1450,
          fromCache: false,
          rawPayload: { source: 'pagespeed' },
          executedAt: now,
        },
      ],
    };

    const leadDto = toLeadDto(leadRecord);
    expect(leadDto.latestAudit?.performanceScore).toBe(42);
    expect(leadDto.latestAudit?.fromCache).toBe(false);

    const webhookDto = toWebhookEventDto({
      id: '55555555-5555-4555-8555-555555555555',
      workspaceId: wsDto.id,
      provider: 'stripe',
      externalEventId: 'evt_123',
      eventType: 'checkout.session.completed',
      amount: 4900,
      currency: 'usd',
      creditsAdded: 200,
      status: WebhookEventStatus.PROCESSED,
      payload: { id: 'evt_123' },
      processedAt: now,
    });
    expect(webhookDto.externalEventId).toBe('evt_123');
    expect(webhookDto.creditsAdded).toBe(200);

    const creditTxDto = toCreditTransactionDto({
      id: '66666666-6666-4666-8666-666666666666',
      workspaceId: wsDto.id,
      userId: '11111111-1111-4111-8111-111111111111',
      delta: -1,
      reason: CreditTransactionReason.AUDIT_EXECUTION,
      referenceId: leadRecord.id,
      createdAt: now,
    });
    expect(creditTxDto.delta).toBe(-1);
    expect(creditTxDto.reason).toBe(CreditTransactionReason.AUDIT_EXECUTION);
  });

  it('computes accurate pagination metadata across edge cases', () => {
    expect(buildPaginationMeta(0, 1, 10)).toEqual({
      total: 0,
      page: 1,
      limit: 10,
      totalPages: 0,
    });
    expect(buildPaginationMeta(15, 1, 10)).toEqual({
      total: 15,
      page: 1,
      limit: 10,
      totalPages: 2,
    });
    expect(buildPaginationMeta(20, 2, 10)).toEqual({
      total: 20,
      page: 2,
      limit: 10,
      totalPages: 2,
    });
  });
});

