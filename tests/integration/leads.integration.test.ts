import { LeadStatus, type PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import type { AppEnv } from '../../src/config/env';
import { createModels } from '../../src/models';
import { createApiV1Router } from '../../src/routes';
import { createLogger } from '../../src/utils/logger';
import {
  cleanTestDatabase,
  createStubRedisManager,
  createTestPrismaClient,
  loadTestEnv,
} from '../helpers/testDb';

describe('Phase 4 Integration Suite — Lead CRUD, Pagination, Filtering & Sorting (leadpulse_test)', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let app: Express;
  let adminToken: string;
  let adminUserId: string;
  let workspaceId: string;

  beforeAll(() => {
    env = loadTestEnv({ RATE_LIMIT_ENABLED: 'false' });
    prisma = createTestPrismaClient(env);
    const models = createModels(prisma);
    const redis = createStubRedisManager(false);
    const silentLogger = createLogger({ level: 'silent' });
    const apiRouter = createApiV1Router({ env, models, redis, logger: silentLogger });
    app = createApp({ env, redis, logger: silentLogger, apiRouter });
  });

  beforeEach(async () => {
    await cleanTestDatabase(prisma, env.DATABASE_URL);
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Lead Admin',
      email: 'admin@leads-crud.test',
      password: 'Password123!',
      workspaceName: 'Leads CRUD Agency',
    });
    expect(reg.status).toBe(201);
    adminToken = reg.body.data.accessToken as string;
    adminUserId = reg.body.data.user.id as string;
    workspaceId = reg.body.data.workspace.id as string;
  });

  afterAll(async () => {
    await cleanTestDatabase(prisma, env.DATABASE_URL);
    await prisma.$disconnect();
  });

  it('supports full Create -> Read -> Update -> Delete lifecycle with sanitization, normalization, and cascade delete', async () => {
    // CREATE
    const created = await request(app)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        companyName: '<script>alert(1)</script>Acme <b>Schools</b>',
        domain: 'HTTPS://Acme-School.ORG/contact',
        contactEmail: 'IT@Acme-School.ORG',
        assignedToId: adminUserId,
      });

    expect(created.status).toBe(201);
    expect(created.body.success).toBe(true);
    expect(created.body.data.companyName).toBe('Acme Schools');
    expect(created.body.data.domain).toBe('acme-school.org');
    expect(created.body.data.contactEmail).toBe('it@acme-school.org');
    expect(created.body.data.status).toBe('NEW');
    expect(created.body.data.score).toBe(0);
    expect(created.body.data.workspaceId).toBe(workspaceId);
    expect(created.body.data.assignedTo?.email).toBe('admin@leads-crud.test');
    expect('passwordHash' in (created.body.data.assignedTo ?? {})).toBe(false);

    const leadId = created.body.data.id as string;

    // Attach an audit report to verify detail inclusion & cascade delete
    await prisma.auditReport.create({
      data: {
        leadId,
        workspaceId,
        performanceScore: 45,
        seoScore: 60,
        sslValid: true,
        httpStatus: 200,
        responseTimeMs: 920,
        fromCache: false,
        rawPayload: { source: 'test' },
      },
    });

    // READ BY ID
    const detail = await request(app)
      .get(`/api/v1/leads/${leadId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.id).toBe(leadId);
    expect(detail.body.data.auditReports).toHaveLength(1);
    expect(detail.body.data.latestAudit?.performanceScore).toBe(45);

    // UPDATE (PATCH)
    const updated = await request(app)
      .patch(`/api/v1/leads/${leadId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        companyName: 'Acme Unified Schools',
        status: 'CONTACTED',
        score: 78,
        assignedToId: null,
      });
    expect(updated.status).toBe(200);
    expect(updated.body.data.companyName).toBe('Acme Unified Schools');
    expect(updated.body.data.status).toBe('CONTACTED');
    expect(updated.body.data.score).toBe(78);
    expect(updated.body.data.assignedToId).toBeNull();

    // DELETE (ADMIN only -> 204)
    const removed = await request(app)
      .delete(`/api/v1/leads/${leadId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(removed.status).toBe(204);

    // Subsequent GET returns 404 and AuditReport rows cascaded cleanly
    const afterDelete = await request(app)
      .get(`/api/v1/leads/${leadId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(afterDelete.status).toBe(404);
    expect(await prisma.auditReport.count({ where: { leadId } })).toBe(0);
  });

  it('paginates, filters by status/minScore/search, and sorts leads accurately', async () => {
    const seedRows = [
      { companyName: 'Alpha Dental', domain: 'alphadental.org', contactEmail: 'a@alphadental.org', status: LeadStatus.AUDITED, score: 85 },
      { companyName: 'Beta Logistics', domain: 'betalogistics.io', contactEmail: 'ops@betalogistics.io', status: LeadStatus.AUDITED, score: 62 },
      { companyName: 'Gamma Clinics', domain: 'gammaclinics.com', contactEmail: 'it@gammaclinics.com', status: LeadStatus.CONTACTED, score: 91 },
      { companyName: 'Delta Legal', domain: 'deltalegal.com', contactEmail: 'partner@deltalegal.com', status: LeadStatus.NEW, score: 0 },
      { companyName: 'Epsilon Solar', domain: 'epsilonsolar.org', contactEmail: 'sales@epsilonsolar.org', status: LeadStatus.CONVERTED, score: 77 },
      { companyName: 'Zeta Dental Group', domain: 'zetadental.com', contactEmail: 'hello@zetadental.com', status: LeadStatus.AUDITED, score: 40 },
      { companyName: 'Eta Manufacturing', domain: 'etamfg.com', contactEmail: 'info@etamfg.com', status: LeadStatus.NEW, score: 15 },
      { companyName: 'Theta Realty', domain: 'thetarealty.com', contactEmail: 'broker@thetarealty.com', status: LeadStatus.CONTACTED, score: 72 },
      { companyName: 'Iota Biotech', domain: 'iotabiotech.io', contactEmail: 'lab@iotabiotech.io', status: LeadStatus.NEW, score: 0 },
      { companyName: 'Kappa Fleet', domain: 'kappafleet.com', contactEmail: 'fleet@kappafleet.com', status: LeadStatus.AUDITED, score: 68 },
      { companyName: 'Lambda Schools', domain: 'lambdaschools.org', contactEmail: 'admin@lambdaschools.org', status: LeadStatus.NEW, score: 0 },
      { companyName: 'Mu Fintech', domain: 'mufintech.io', contactEmail: 'cto@mufintech.io', status: LeadStatus.CONVERTED, score: 95 },
    ];

    await prisma.lead.createMany({
      data: seedRows.map((row) => ({
        ...row,
        workspaceId,
        createdById: adminUserId,
        assignedToId: adminUserId,
      })),
    });

    // Pagination across 3 pages (limit=5, total=12 -> totalPages=3)
    const p1 = await request(app)
      .get('/api/v1/leads?page=1&limit=5&sortBy=companyName&sortOrder=asc')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(p1.status).toBe(200);
    expect(p1.body.data).toHaveLength(5);
    expect(p1.body.meta).toEqual({ total: 12, page: 1, limit: 5, totalPages: 3 });

    const p2 = await request(app)
      .get('/api/v1/leads?page=2&limit=5&sortBy=companyName&sortOrder=asc')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(p2.body.data).toHaveLength(5);

    const p3 = await request(app)
      .get('/api/v1/leads?page=3&limit=5&sortBy=companyName&sortOrder=asc')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(p3.body.data).toHaveLength(2);

    const allIds = [
      ...(p1.body.data as Array<{ id: string }>).map((l) => l.id),
      ...(p2.body.data as Array<{ id: string }>).map((l) => l.id),
      ...(p3.body.data as Array<{ id: string }>).map((l) => l.id),
    ];
    expect(new Set(allIds).size).toBe(12);

    // Filter by status=AUDITED + minScore=65 + sortBy=score desc
    const filtered = await request(app)
      .get('/api/v1/leads?status=AUDITED&minScore=65&sortBy=score&sortOrder=desc')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.meta.total).toBe(2);
    expect((filtered.body.data as Array<{ score: number }>).map((l) => l.score)).toEqual([85, 68]);

    // Case-insensitive search across company/domain/email
    const searchDental = await request(app)
      .get('/api/v1/leads?search=DENTAL&sortBy=score&sortOrder=desc')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(searchDental.status).toBe(200);
    expect(searchDental.body.meta.total).toBe(2);
    expect((searchDental.body.data as Array<{ domain: string }>).map((l) => l.domain)).toEqual([
      'alphadental.org',
      'zetadental.com',
    ]);
  });

  it('rejects invalid UUIDs, out-of-bounds queries, unknown sort fields, SSRF domains, and mass assignment with 422', async () => {
    expect(
      (await request(app).get('/api/v1/leads/not-a-uuid').set('Authorization', `Bearer ${adminToken}`))
        .status,
    ).toBe(422);

    expect(
      (await request(app).get('/api/v1/leads?limit=101').set('Authorization', `Bearer ${adminToken}`))
        .status,
    ).toBe(422);

    expect(
      (await request(app).get('/api/v1/leads?sortBy=createdById').set('Authorization', `Bearer ${adminToken}`))
        .status,
    ).toBe(422);

    expect(
      (await request(app).get('/api/v1/leads?workspaceId=evil').set('Authorization', `Bearer ${adminToken}`))
        .status,
    ).toBe(422);

    const badDomain = await request(app)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        companyName: 'Internal Host',
        domain: '127.0.0.1',
        contactEmail: 'admin@internal.test',
      });
    expect(badDomain.status).toBe(422);

    const massAssign = await request(app)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        companyName: 'Good Co',
        domain: 'goodco.org',
        contactEmail: 'hello@goodco.org',
        workspaceId,
      });
    expect(massAssign.status).toBe(422);
  });
});

