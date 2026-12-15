import type { PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import type { AppEnv } from '../../src/config/env';
import { createModels } from '../../src/models';
import { createV1Routers } from '../../src/routes';
import type {
  MailDeliveryReceipt,
  MailTransportAdapter,
  OutgoingMailPayload,
} from '../../src/services/mail.service';
import { createLogger } from '../../src/utils/logger';
import {
  cleanTestDatabase,
  createStubRedisManager,
  createTestPrismaClient,
  loadTestEnv,
} from '../helpers/testDb';

describe('Phase 6 Integration Suite — Branded HTML SMTP Outreach Email (leadpulse_test)', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let app: Express;

  let sendMailImpl: (payload: OutgoingMailPayload) => Promise<MailDeliveryReceipt>;
  const sentPayloads: OutgoingMailPayload[] = [];

  let adminAToken: string;
  let agentAToken: string;
  let adminBToken: string;
  let workspaceAId: string;
  let agentAId: string;
  let auditedAssignedLeadId: string;
  let unauditedLeadId: string;
  let auditedUnassignedLeadId: string;
  let workspaceBLeadId: string;

  beforeAll(() => {
    env = loadTestEnv({
      RATE_LIMIT_ENABLED: 'false',
      SMTP_HOST: 'smtp.ethereal.email',
      SMTP_PORT: '587',
      SMTP_USER: 'test-smtp-user',
      SMTP_PASS: 'test-smtp-pass',
      SMTP_FROM: 'LeadPulse Audits <audits@leadpulse.local>',
    });
    prisma = createTestPrismaClient(env);
    const models = createModels(prisma);
    const redis = createStubRedisManager(false);
    const silentLogger = createLogger({ level: 'silent' });

    const mailTransport: MailTransportAdapter = {
      sendMail: (payload) => sendMailImpl(payload),
    };

    const { apiRouter, webhookRouter } = createV1Routers({
      env,
      models,
      redis,
      logger: silentLogger,
      mailTransport,
    });

    app = createApp({
      env,
      redis,
      logger: silentLogger,
      webhookRouter,
      apiRouter,
    });
  });

  beforeEach(async () => {
    await cleanTestDatabase(prisma, env.DATABASE_URL);
    sentPayloads.length = 0;

    sendMailImpl = vi.fn(async (payload: OutgoingMailPayload) => {
      sentPayloads.push(payload);
      return {
        messageId: '<msg-test-001@leadpulse.local>',
        previewUrl: 'https://ethereal.email/message/mock-preview',
      };
    });

    // Workspace A
    const regA = await request(app).post('/api/v1/auth/register').send({
      name: 'Email Admin A',
      email: 'admin-a@email.test',
      password: 'Password123!',
      workspaceName: 'Outreach Agency A',
    });
    adminAToken = regA.body.data.accessToken as string;
    workspaceAId = regA.body.data.workspace.id as string;

    const createdAgent = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Email Agent A',
        email: 'agent-a@email.test',
        password: 'Password123!',
        role: 'AGENT',
      });
    agentAId = createdAgent.body.data.id as string;

    agentAToken = (
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'agent-a@email.test', password: 'Password123!' })
    ).body.data.accessToken as string;

    // Workspace B
    const regB = await request(app).post('/api/v1/auth/register').send({
      name: 'Email Admin B',
      email: 'admin-b@email.test',
      password: 'Password123!',
      workspaceName: 'Outreach Agency B',
    });
    adminBToken = regB.body.data.accessToken as string;
    const workspaceBId = regB.body.data.workspace.id as string;

    // Lead 1: Audited & assigned to Agent A
    auditedAssignedLeadId = (
      await request(app)
        .post('/api/v1/leads')
        .set('Authorization', `Bearer ${adminAToken}`)
        .send({
          companyName: 'Acme Academy',
          domain: 'acme-school.org',
          contactEmail: 'it@acme-school.org',
          assignedToId: agentAId,
        })
    ).body.data.id as string;

    await prisma.auditReport.create({
      data: {
        leadId: auditedAssignedLeadId,
        workspaceId: workspaceAId,
        performanceScore: 44,
        seoScore: 61,
        sslValid: true,
        httpStatus: 200,
        responseTimeMs: 1320,
        fromCache: false,
        rawPayload: { mocked: true },
      },
    });
    await prisma.lead.update({
      where: { id: auditedAssignedLeadId },
      data: { status: 'AUDITED', score: 41 },
    });

    // Lead 2: Unaudited (NEW)
    unauditedLeadId = (
      await request(app)
        .post('/api/v1/leads')
        .set('Authorization', `Bearer ${adminAToken}`)
        .send({
          companyName: 'Fresh Prospect',
          domain: 'freshprospect.org',
          contactEmail: 'hello@freshprospect.org',
          assignedToId: agentAId,
        })
    ).body.data.id as string;

    // Lead 3: Audited & UNASSIGNED
    auditedUnassignedLeadId = (
      await request(app)
        .post('/api/v1/leads')
        .set('Authorization', `Bearer ${adminAToken}`)
        .send({
          companyName: 'Unassigned Corp',
          domain: 'unassigned.org',
          contactEmail: 'ops@unassigned.org',
        })
    ).body.data.id as string;

    await prisma.auditReport.create({
      data: {
        leadId: auditedUnassignedLeadId,
        workspaceId: workspaceAId,
        performanceScore: 30,
        seoScore: 50,
        sslValid: false,
        httpStatus: 200,
        responseTimeMs: 1900,
        fromCache: false,
        rawPayload: { mocked: true },
      },
    });
    await prisma.lead.update({
      where: { id: auditedUnassignedLeadId },
      data: { status: 'AUDITED', score: 71 },
    });

    // Lead 4: Workspace B audited lead
    workspaceBLeadId = (
      await request(app)
        .post('/api/v1/leads')
        .set('Authorization', `Bearer ${adminBToken}`)
        .send({
          companyName: 'Tenant B Co',
          domain: 'tenant-b.org',
          contactEmail: 'ceo@tenant-b.org',
        })
    ).body.data.id as string;

    await prisma.auditReport.create({
      data: {
        leadId: workspaceBLeadId,
        workspaceId: workspaceBId,
        performanceScore: 55,
        seoScore: 65,
        sslValid: true,
        httpStatus: 200,
        responseTimeMs: 700,
        fromCache: false,
        rawPayload: { mocked: true },
      },
    });
  });

  afterAll(async () => {
    await cleanTestDatabase(prisma, env.DATABASE_URL);
    await prisma.$disconnect();
  });

  it('dispatches branded HTML audit email and transitions lead to CONTACTED', async () => {
    const res = await request(app)
      .post(`/api/v1/leads/${auditedAssignedLeadId}/send-email`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({
        customMessage: '<script>alert(1)</script>Let us boost your Core Web Vitals!',
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.lead.status).toBe('CONTACTED');
    expect(res.body.data.recipientEmail).toBe('it@acme-school.org');
    expect(res.body.data.messageId).toBe('<msg-test-001@leadpulse.local>');
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]?.html).toContain('44/100');
    expect(sentPayloads[0]?.html).toContain('61/100');
    expect(sentPayloads[0]?.html).not.toContain('<script>');
    expect(sentPayloads[0]?.html).toContain('Let us boost your Core Web Vitals!');

    const dbLead = await prisma.lead.findUnique({ where: { id: auditedAssignedLeadId } });
    expect(dbLead?.status).toBe('CONTACTED');
  });

  it('rejects unaudited leads (400), invalid payloads (422), and preserves status on SMTP 502 failure', async () => {
    // 1. Unaudited lead -> 400 LEAD_NOT_AUDITED
    const unauditedRes = await request(app)
      .post(`/api/v1/leads/${unauditedLeadId}/send-email`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({});
    expect(unauditedRes.status).toBe(400);
    expect(unauditedRes.body.error.code).toBe('LEAD_NOT_AUDITED');
    expect(sentPayloads).toHaveLength(0);

    // 2. Invalid recipientEmail / unknown body field -> 422
    const invalidPayload = await request(app)
      .post(`/api/v1/leads/${auditedAssignedLeadId}/send-email`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ recipientEmail: 'not-an-email', extraField: 'blocked' });
    expect(invalidPayload.status).toBe(422);

    // 3. SMTP failure -> 502 EMAIL_DELIVERY_FAILED and lead status stays AUDITED
    sendMailImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED smtp.ethereal.email');
    });

    const smtpFail = await request(app)
      .post(`/api/v1/leads/${auditedAssignedLeadId}/send-email`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({});
    expect(smtpFail.status).toBe(502);
    expect(smtpFail.body.error.code).toBe('EMAIL_DELIVERY_FAILED');

    const dbLeadAfterFail = await prisma.lead.findUnique({
      where: { id: auditedAssignedLeadId },
    });
    expect(dbLeadAfterFail?.status).toBe('AUDITED');
  });

  it('enforces AGENT assignment scoping (403) and strict cross-workspace isolation (404)', async () => {
    const unassignedRes = await request(app)
      .post(`/api/v1/leads/${auditedUnassignedLeadId}/send-email`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({});
    expect(unassignedRes.status).toBe(403);
    expect(unassignedRes.body.error.code).toBe('FORBIDDEN');

    const crossWsRes = await request(app)
      .post(`/api/v1/leads/${workspaceBLeadId}/send-email`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({});
    expect(crossWsRes.status).toBe(404);
    expect(crossWsRes.body.error.code).toBe('LEAD_NOT_FOUND');
    expect(sentPayloads).toHaveLength(0);
  });
});

