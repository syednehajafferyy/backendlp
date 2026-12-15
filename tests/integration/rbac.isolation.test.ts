import type { PrismaClient } from '@prisma/client';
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

describe('Phase 4 Integration Suite — Lead RBAC, Agent Scoping & Cross-Workspace Isolation (leadpulse_test)', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let app: Express;

  let adminAToken: string;
  let managerAToken: string;
  let agent1Token: string;
  let agent2Token: string;
  let agent1Id: string;
  let agent2Id: string;

  let adminBToken: string;
  let adminBUserId: string;

  let leadAssignedToAgent1Id: string;
  let leadAssignedToAgent2Id: string;
  let leadUnassignedId: string;
  let leadInWorkspaceBId: string;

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

    // Workspace A: ADMIN + MANAGER + AGENT 1 + AGENT 2
    const regA = await request(app).post('/api/v1/auth/register').send({
      name: 'Admin A',
      email: 'admin-a@iso.test',
      password: 'Password123!',
      workspaceName: 'Workspace A',
    });
    adminAToken = regA.body.data.accessToken as string;

    await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Manager A',
        email: 'manager-a@iso.test',
        password: 'Password123!',
        role: 'MANAGER',
      });

    const a1 = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Agent One',
        email: 'agent1@iso.test',
        password: 'Password123!',
        role: 'AGENT',
      });
    agent1Id = a1.body.data.id as string;

    const a2 = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Agent Two',
        email: 'agent2@iso.test',
        password: 'Password123!',
        role: 'AGENT',
      });
    agent2Id = a2.body.data.id as string;

    managerAToken = (
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'manager-a@iso.test', password: 'Password123!' })
    ).body.data.accessToken as string;

    agent1Token = (
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'agent1@iso.test', password: 'Password123!' })
    ).body.data.accessToken as string;

    agent2Token = (
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'agent2@iso.test', password: 'Password123!' })
    ).body.data.accessToken as string;

    // Workspace B: ADMIN B
    const regB = await request(app).post('/api/v1/auth/register').send({
      name: 'Admin B',
      email: 'admin-b@iso.test',
      password: 'Password123!',
      workspaceName: 'Workspace B',
    });
    adminBToken = regB.body.data.accessToken as string;
    adminBUserId = regB.body.data.user.id as string;

    // Create 3 leads in Workspace A
    leadAssignedToAgent1Id = (
      await request(app)
        .post('/api/v1/leads')
        .set('Authorization', `Bearer ${managerAToken}`)
        .send({
          companyName: 'Agent1 Prospect',
          domain: 'agent1-prospect.org',
          contactEmail: 'a1@agent1-prospect.org',
          assignedToId: agent1Id,
        })
    ).body.data.id as string;

    leadAssignedToAgent2Id = (
      await request(app)
        .post('/api/v1/leads')
        .set('Authorization', `Bearer ${managerAToken}`)
        .send({
          companyName: 'Agent2 Prospect',
          domain: 'agent2-prospect.org',
          contactEmail: 'a2@agent2-prospect.org',
          assignedToId: agent2Id,
        })
    ).body.data.id as string;

    leadUnassignedId = (
      await request(app)
        .post('/api/v1/leads')
        .set('Authorization', `Bearer ${adminAToken}`)
        .send({
          companyName: 'Unassigned Prospect',
          domain: 'unassigned-prospect.org',
          contactEmail: 'info@unassigned-prospect.org',
        })
    ).body.data.id as string;

    // Create 1 lead in Workspace B
    leadInWorkspaceBId = (
      await request(app)
        .post('/api/v1/leads')
        .set('Authorization', `Bearer ${adminBToken}`)
        .send({
          companyName: 'Secret Tenant B Co',
          domain: 'tenant-b-secret.org',
          contactEmail: 'ceo@tenant-b-secret.org',
        })
    ).body.data.id as string;
  });

  afterAll(async () => {
    await cleanTestDatabase(prisma, env.DATABASE_URL);
    await prisma.$disconnect();
  });

  it('restricts AGENT to viewing only their own assigned leads and blocks create/edit/delete', async () => {
    const listRes = await request(app)
      .get('/api/v1/leads')
      .set('Authorization', `Bearer ${agent1Token}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.meta.total).toBe(1);
    expect(listRes.body.data[0].id).toBe(leadAssignedToAgent1Id);

    // Can read own assigned lead
    expect(
      (
        await request(app)
          .get(`/api/v1/leads/${leadAssignedToAgent1Id}`)
          .set('Authorization', `Bearer ${agent1Token}`)
      ).status,
    ).toBe(200);

    // Cannot read another agent's lead or unassigned lead -> 403
    expect(
      (
        await request(app)
          .get(`/api/v1/leads/${leadAssignedToAgent2Id}`)
          .set('Authorization', `Bearer ${agent1Token}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/v1/leads/${leadUnassignedId}`)
          .set('Authorization', `Bearer ${agent1Token}`)
      ).status,
    ).toBe(403);

    // Cannot query another agent's assignedToId -> 403
    expect(
      (
        await request(app)
          .get(`/api/v1/leads?assignedToId=${agent2Id}`)
          .set('Authorization', `Bearer ${agent1Token}`)
      ).status,
    ).toBe(403);

    // Cannot create, update, or delete -> 403
    expect(
      (
        await request(app)
          .post('/api/v1/leads')
          .set('Authorization', `Bearer ${agent1Token}`)
          .send({
            companyName: 'Sneaky Co',
            domain: 'sneaky.org',
            contactEmail: 'a@sneaky.org',
          })
      ).status,
    ).toBe(403);

    expect(
      (
        await request(app)
          .patch(`/api/v1/leads/${leadAssignedToAgent1Id}`)
          .set('Authorization', `Bearer ${agent1Token}`)
          .send({ status: 'CONVERTED' })
      ).status,
    ).toBe(403);

    expect(
      (
        await request(app)
          .delete(`/api/v1/leads/${leadAssignedToAgent1Id}`)
          .set('Authorization', `Bearer ${agent1Token}`)
      ).status,
    ).toBe(403);

    // Sanity check Agent 2 sees only their 1 lead
    const agent2List = await request(app)
      .get('/api/v1/leads')
      .set('Authorization', `Bearer ${agent2Token}`);
    expect(agent2List.body.meta.total).toBe(1);
    expect(agent2List.body.data[0].id).toBe(leadAssignedToAgent2Id);
  });

  it('allows MANAGER to view/create/assign/edit within workspace, but blocks DELETE (403)', async () => {
    const listAll = await request(app)
      .get('/api/v1/leads')
      .set('Authorization', `Bearer ${managerAToken}`);
    expect(listAll.status).toBe(200);
    expect(listAll.body.meta.total).toBe(3);

    // Reassign unassigned lead to Agent 1
    const reassigned = await request(app)
      .patch(`/api/v1/leads/${leadUnassignedId}`)
      .set('Authorization', `Bearer ${managerAToken}`)
      .send({ assignedToId: agent1Id });
    expect(reassigned.status).toBe(200);
    expect(reassigned.body.data.assignedToId).toBe(agent1Id);

    // Cannot delete -> 403
    const delRes = await request(app)
      .delete(`/api/v1/leads/${leadUnassignedId}`)
      .set('Authorization', `Bearer ${managerAToken}`);
    expect(delRes.status).toBe(403);
    expect(delRes.body.error.code).toBe('FORBIDDEN');
  });

  it('enforces strict cross-workspace isolation without leaking existence of other tenants leads', async () => {
    // Workspace A list NEVER returns Workspace B lead
    const listA = await request(app)
      .get('/api/v1/leads')
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(listA.status).toBe(200);
    expect(listA.body.meta.total).toBe(3);
    expect(
      (listA.body.data as Array<{ id: string }>).some((l) => l.id === leadInWorkspaceBId),
    ).toBe(false);

    // ADMIN A GET / PATCH / DELETE on Workspace B lead ALL return 404 (no existence leak)
    const crossGet = await request(app)
      .get(`/api/v1/leads/${leadInWorkspaceBId}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(crossGet.status).toBe(404);
    expect(crossGet.body.error.code).toBe('LEAD_NOT_FOUND');

    const crossPatch = await request(app)
      .patch(`/api/v1/leads/${leadInWorkspaceBId}`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ companyName: 'Hijacked Name' });
    expect(crossPatch.status).toBe(404);

    const crossDelete = await request(app)
      .delete(`/api/v1/leads/${leadInWorkspaceBId}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(crossDelete.status).toBe(404);

    // AGENT A requesting Workspace B lead also receives 404 (not 403, preventing cross-tenant oracle)
    const agentCrossGet = await request(app)
      .get(`/api/v1/leads/${leadInWorkspaceBId}`)
      .set('Authorization', `Bearer ${agent1Token}`);
    expect(agentCrossGet.status).toBe(404);

    // Cross-workspace user assignment blocked on POST and PATCH -> 400 INVALID_ASSIGNEE
    const crossAssignCreate = await request(app)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        companyName: 'Cross Assign Test',
        domain: 'crossassign.org',
        contactEmail: 'hi@crossassign.org',
        assignedToId: adminBUserId,
      });
    expect(crossAssignCreate.status).toBe(400);
    expect(crossAssignCreate.body.error.code).toBe('INVALID_ASSIGNEE');

    const crossAssignPatch = await request(app)
      .patch(`/api/v1/leads/${leadAssignedToAgent1Id}`)
      .set('Authorization', `Bearer ${managerAToken}`)
      .send({ assignedToId: adminBUserId });
    expect(crossAssignPatch.status).toBe(400);
    expect(crossAssignPatch.body.error.code).toBe('INVALID_ASSIGNEE');

    // Confirm Workspace B's lead is completely intact
    const verifyB = await request(app)
      .get(`/api/v1/leads/${leadInWorkspaceBId}`)
      .set('Authorization', `Bearer ${adminBToken}`);
    expect(verifyB.status).toBe(200);
    expect(verifyB.body.data.companyName).toBe('Secret Tenant B Co');
  });

  it('rejects unauthenticated requests to all lead routes with 401', async () => {
    expect((await request(app).get('/api/v1/leads')).status).toBe(401);
    expect((await request(app).post('/api/v1/leads').send({})).status).toBe(401);
    expect((await request(app).get(`/api/v1/leads/${leadAssignedToAgent1Id}`)).status).toBe(401);
    expect((await request(app).patch(`/api/v1/leads/${leadAssignedToAgent1Id}`).send({})).status).toBe(401);
    expect((await request(app).delete(`/api/v1/leads/${leadAssignedToAgent1Id}`)).status).toBe(401);
  });
});

