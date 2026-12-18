import { LeadStatus, PlanTier, UserRole, type Lead, type User, type Workspace } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { parseEnv } from '../../src/config/env';
import type { RedisClientLike, RedisManager } from '../../src/config/redis';
import {
  DEFAULT_DESIGNATED_ADMIN_PASSWORD_HASH,
  DESIGNATED_ADMIN_EMAIL,
} from '../../src/config/roles';
import type { LeadWithRelations, ModelsRegistry } from '../../src/models';
import { createV1Routers } from '../../src/routes';
import { hashPassword } from '../../src/utils/auth';
import { createLogger } from '../../src/utils/logger';

function createSilentRedis(): RedisManager {
  const client: RedisClientLike = {
    status: 'end',
    connect: vi.fn(async () => {}),
    ping: vi.fn(async () => 'ERR'),
    get: vi.fn(async () => null),
    set: vi.fn(async () => 'OK' as const),
    del: vi.fn(async () => 0),
    incr: vi.fn(async () => 1),
    pexpire: vi.fn(async () => 1),
    pttl: vi.fn(async () => 60000),
    quit: vi.fn(async () => 'OK'),
    disconnect: vi.fn(),
    on: vi.fn(),
  };
  return {
    client,
    isReady: () => false,
    connect: vi.fn(async () => false),
    disconnect: vi.fn(async () => {}),
    getDiagnostics: () => ({
      available: false,
      status: 'disconnected',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: null,
      lastErrorAt: null,
      diagnostic: 'unavailable',
    }),
    checkHealth: vi.fn(async () => ({
      available: false,
      status: 'disconnected',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: null,
      lastErrorAt: null,
      diagnostic: 'unavailable',
      latencyMs: null,
    })),
  };
}

describe('Strict Single-Admin & Public Role Enforcement (End-to-End API Suite)', () => {
  const env = parseEnv({
    NODE_ENV: 'test',
    PORT: '4000',
    DATABASE_URL: 'postgresql://postgres:test@127.0.0.1:5432/leadpulse_test?schema=public',
    REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_ACCESS_SECRET: 'strict_roles_access_secret_at_least_32_chars_01',
    JWT_REFRESH_SECRET: 'strict_roles_refresh_secret_at_least_32_chars_02',
    CORS_ORIGINS: 'http://localhost:5173',
    RATE_LIMIT_ENABLED: 'false',
  });

  async function createTestHarness() {
    const now = new Date();
    const wsAdmin: Workspace = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'LeadPulse Admin Workspace',
      slug: 'leadpulse-admin',
      auditCredits: 100,
      planTier: PlanTier.ENTERPRISE,
      createdAt: now,
      updatedAt: now,
    };
    const wsPublic: Workspace = {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Alice Workspace',
      slug: 'alice-ws',
      auditCredits: 10,
      planTier: PlanTier.STARTER,
      createdAt: now,
      updatedAt: now,
    };

    const publicPassHash = await hashPassword('PublicUser123!');

    const users = new Map<string, User>();
    const adminUser: User = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      workspaceId: wsAdmin.id,
      name: 'LeadPulse Administrator',
      email: DESIGNATED_ADMIN_EMAIL,
      passwordHash: DEFAULT_DESIGNATED_ADMIN_PASSWORD_HASH,
      role: UserRole.ADMIN,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    const aliceUser: User = {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      workspaceId: wsPublic.id,
      name: 'Alice Public',
      email: 'alice@example.com',
      passwordHash: publicPassHash,
      role: UserRole.PUBLIC,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    const bobUser: User = {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      workspaceId: wsPublic.id,
      name: 'Bob Public',
      email: 'bob@example.com',
      passwordHash: publicPassHash,
      role: UserRole.PUBLIC,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };

    users.set(adminUser.id, adminUser);
    users.set(aliceUser.id, aliceUser);
    users.set(bobUser.id, bobUser);

    const workspaces = new Map<string, Workspace>([
      [wsAdmin.id, wsAdmin],
      [wsPublic.id, wsPublic],
    ]);

    const leads = new Map<string, Lead>();
    const leadForAlice: Lead = {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      workspaceId: wsAdmin.id,
      companyName: 'Alice Assigned Co',
      domain: 'alice-assigned.example.com',
      contactEmail: 'hello@alice-assigned.example.com',
      status: LeadStatus.NEW,
      score: 0,
      assignedToId: aliceUser.id,
      createdById: adminUser.id,
      createdAt: now,
      updatedAt: now,
    };
    const leadUnassigned: Lead = {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      workspaceId: wsAdmin.id,
      companyName: 'Unassigned Prospect',
      domain: 'unassigned.example.com',
      contactEmail: 'hello@unassigned.example.com',
      status: LeadStatus.NEW,
      score: 0,
      assignedToId: null,
      createdById: adminUser.id,
      createdAt: now,
      updatedAt: now,
    };
    leads.set(leadForAlice.id, leadForAlice);
    leads.set(leadUnassigned.id, leadUnassigned);

    const toWithRelations = (lead: Lead): LeadWithRelations => ({
      ...lead,
      assignedTo: lead.assignedToId ? (users.get(lead.assignedToId) ?? null) : null,
      auditReports: [],
    });

    const models = {
      user: {
        findByEmailWithWorkspace: vi.fn(async (email: string) => {
          const match = Array.from(users.values()).find(
            (u) => u.email.toLowerCase() === email.toLowerCase(),
          );
          if (!match) return null;
          return { user: match, workspace: workspaces.get(match.workspaceId) ?? wsAdmin };
        }),
        findPublicById: vi.fn(async (id: string) => users.get(id) ?? null),
        findByIdWithWorkspace: vi.fn(async (id: string) => {
          const u = users.get(id);
          if (!u) return null;
          return { user: u, workspace: workspaces.get(u.workspaceId) ?? wsAdmin };
        }),
        findByIdInWorkspace: vi.fn(async (id: string, wsId: string) => {
          const u = users.get(id);
          return u && u.workspaceId === wsId ? u : null;
        }),
        findActiveById: vi.fn(async (id: string) => {
          const u = users.get(id);
          return u && u.isActive ? u : null;
        }),
        listInWorkspace: vi.fn(async (wsId: string) =>
          Array.from(users.values()).filter((u) => u.workspaceId === wsId && u.isActive),
        ),
        listAllActive: vi.fn(async () =>
          Array.from(users.values()).filter((u) => u.isActive),
        ),
        createInWorkspace: vi.fn(async (params: { workspaceId: string; name: string; email: string; passwordHash: string; role: UserRole }) => {
          const created: User = {
            id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
            workspaceId: params.workspaceId,
            name: params.name,
            email: params.email,
            passwordHash: params.passwordHash,
            role: params.role,
            isActive: true,
            createdAt: now,
            updatedAt: now,
          };
          users.set(created.id, created);
          return created;
        }),
        createWorkspaceAndAdmin: vi.fn(async (params: { workspaceName: string; workspaceSlug: string; starterCredits: number; name: string; email: string; passwordHash: string; role: UserRole }) => {
          const ws: Workspace = {
            id: '77777777-7777-4777-8777-777777777777',
            name: params.workspaceName,
            slug: params.workspaceSlug,
            auditCredits: params.starterCredits,
            planTier: PlanTier.STARTER,
            createdAt: now,
            updatedAt: now,
          };
          workspaces.set(ws.id, ws);
          const created: User = {
            id: '88888888-8888-4888-8888-888888888888',
            workspaceId: ws.id,
            name: params.name,
            email: params.email,
            passwordHash: params.passwordHash,
            role: params.role,
            isActive: true,
            createdAt: now,
            updatedAt: now,
          };
          users.set(created.id, created);
          return { user: created, workspace: ws };
        }),
        updateById: vi.fn(async (id: string, data: { name?: string; email?: string; passwordHash?: string }) => {
          const existing = users.get(id);
          if (!existing) throw new Error('User not found');
          const updated: User = {
            ...existing,
            ...(data.name !== undefined ? { name: data.name } : {}),
            ...(data.email !== undefined ? { email: data.email } : {}),
            ...(data.passwordHash !== undefined ? { passwordHash: data.passwordHash } : {}),
            updatedAt: new Date(),
          };
          users.set(id, updated);
          return updated;
        }),
        deletePublicUserSafely: vi.fn(async (params: { userId: string; fallbackCreatorId: string }) => {
          for (const [leadId, lead] of leads.entries()) {
            if (lead.createdById === params.userId || lead.assignedToId === params.userId) {
              leads.set(leadId, {
                ...lead,
                createdById: lead.createdById === params.userId ? params.fallbackCreatorId : lead.createdById,
                assignedToId: lead.assignedToId === params.userId ? null : lead.assignedToId,
              });
            }
          }
          users.delete(params.userId);
        }),
      },
      refreshToken: {
        create: vi.fn(async () => ({})),
        findByTokenHash: vi.fn(async () => null),
        rotateAtomically: vi.fn(async () => ({ rotated: true })),
        revokeByTokenHash: vi.fn(async () => {}),
        revokeFamily: vi.fn(async () => {}),
      },
      workspace: {
        findById: vi.fn(async (id: string) => workspaces.get(id) ?? null),
        findBySlug: vi.fn(async () => null),
        deductCreditsAtomically: vi.fn(),
        refundCreditsAtomically: vi.fn(),
        overrideCredits: vi.fn(),
      },
      lead: {
        listInWorkspace: vi.fn(async (filters: { assignedToId?: string; page: number; limit: number }) => {
          const all = Array.from(leads.values()).filter((l) =>
            filters.assignedToId ? l.assignedToId === filters.assignedToId : true,
          );
          return {
            items: all.map(toWithRelations),
            meta: { total: all.length, page: filters.page, limit: filters.limit, totalPages: 1 },
          };
        }),
        findById: vi.fn(async (id: string) => {
          const l = leads.get(id);
          return l ? toWithRelations(l) : null;
        }),
        findByIdInWorkspace: vi.fn(async (id: string) => {
          const l = leads.get(id);
          return l ? toWithRelations(l) : null;
        }),
        createInWorkspace: vi.fn(async (data: { workspaceId: string; companyName: string; domain: string; contactEmail: string; assignedToId?: string | null; createdById: string }) => {
          const created: Lead = {
            id: '66666666-6666-4666-8666-666666666666',
            workspaceId: data.workspaceId,
            companyName: data.companyName,
            domain: data.domain,
            contactEmail: data.contactEmail,
            status: LeadStatus.NEW,
            score: 0,
            assignedToId: data.assignedToId ?? null,
            createdById: data.createdById,
            createdAt: now,
            updatedAt: now,
          };
          leads.set(created.id, created);
          return toWithRelations(created);
        }),
        updateById: vi.fn(async (id: string, data: Partial<Lead>) => {
          const existing = leads.get(id);
          if (!existing) return null;
          const next = { ...existing, ...data, updatedAt: new Date() };
          leads.set(id, next);
          return toWithRelations(next);
        }),
        updateInWorkspace: vi.fn(),
        deleteById: vi.fn(async (id: string) => leads.delete(id)),
        deleteInWorkspace: vi.fn(),
      },
      auditReport: {
        createAndUpdateLead: vi.fn(),
        findLatestByLeadInWorkspace: vi.fn(),
        listByLeadInWorkspace: vi.fn(),
      },
      billing: {
        recordWebhookAndCreditWorkspace: vi.fn(),
        recordIgnoredWebhook: vi.fn(),
        listWebhookEventsInWorkspace: vi.fn(async () => ({ items: [], meta: { total: 0, page: 1, limit: 10, totalPages: 0 } })),
        listRecentTransactionsInWorkspace: vi.fn(async () => ({ items: [], meta: { total: 0, page: 1, limit: 10, totalPages: 0 } })),
      },
    } as unknown as ModelsRegistry;

    const redis = createSilentRedis();
    const { apiRouter, webhookRouter } = createV1Routers({
      env,
      models,
      redis,
      logger: createLogger({ level: 'silent' }),
    });
    const app = createApp({
      env,
      redis,
      logger: createLogger({ level: 'silent' }),
      webhookRouter,
      apiRouter,
    });

    return { app, adminUser, aliceUser, bobUser, leadForAlice, leadUnassigned };
  }

  it('authenticates designated admin in ADMIN mode, blocks admin in PUBLIC mode, and blocks public users in ADMIN mode with exact error', async () => {
    const { app } = await createTestHarness();

    // 1. Designated admin logs in via Admin portal -> 200 ADMIN
    const adminLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: DESIGNATED_ADMIN_EMAIL, password: 'admin@123', portal: 'ADMIN' });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.body.data.user.role).toBe('ADMIN');

    // 2. Designated admin must NOT enter Public mode -> 403
    const adminAsPublic = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: DESIGNATED_ADMIN_EMAIL, password: 'admin@123', portal: 'PUBLIC' });
    expect(adminAsPublic.status).toBe(403);
    expect(adminAsPublic.body.error.code).toBe('PUBLIC_PORTAL_FORBIDDEN');

    // 3. Normal public user trying Admin mode -> 403 exact authorization message
    const publicAsAdmin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alice@example.com', password: 'PublicUser123!', portal: 'ADMIN' });
    expect(publicAsAdmin.status).toBe(403);
    expect(publicAsAdmin.body.error.message).toBe(
      'You are not authorized to access the Admin portal.',
    );

    // 4. Normal public user logging in via Public mode -> 200 PUBLIC
    const publicLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alice@example.com', password: 'PublicUser123!', portal: 'PUBLIC' });
    expect(publicLogin.status).toBe(200);
    expect(publicLogin.body.data.user.role).toBe('PUBLIC');
  });

  it('prevents self-escalation during registration and blocks creating any second ADMIN user', async () => {
    const { app } = await createTestHarness();

    // Register with injected role field -> 422 strict validation rejection
    const injectedRole = await request(app).post('/api/v1/auth/register').send({
      name: 'Sneaky User',
      email: 'sneaky@example.com',
      password: 'SneakyUser123!',
      role: 'ADMIN',
    });
    expect(injectedRole.status).toBe(422);

    // Normal registration -> ALWAYS PUBLIC
    const normalReg = await request(app).post('/api/v1/auth/register').send({
      name: 'New Public',
      email: 'newpublic@example.com',
      password: 'NewPublic123!',
    });
    expect(normalReg.status).toBe(201);
    expect(normalReg.body.data.user.role).toBe('PUBLIC');

    // Even ADMIN cannot create a second ADMIN via POST /api/v1/users -> 403 SINGLE_ADMIN_VIOLATION
    const adminLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: DESIGNATED_ADMIN_EMAIL, password: 'admin@123', portal: 'ADMIN' });
    const adminToken = adminLogin.body.data.accessToken as string;

    const secondAdmin = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Second Admin',
        email: 'secondadmin@example.com',
        password: 'SecondAdmin123!',
        role: 'ADMIN',
      });
    expect(secondAdmin.status).toBe(403);
    expect(secondAdmin.body.error.code).toBe('SINGLE_ADMIN_VIOLATION');
  });

  it('isolates PUBLIC users to assigned leads, blocks all lead assignment & admin endpoints with 403, and allows ADMIN full assignment/reassignment', async () => {
    const { app, aliceUser, bobUser, leadForAlice, leadUnassigned } = await createTestHarness();

    const adminLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: DESIGNATED_ADMIN_EMAIL, password: 'admin@123', portal: 'ADMIN' });
    const adminToken = adminLogin.body.data.accessToken as string;

    const aliceLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alice@example.com', password: 'PublicUser123!', portal: 'PUBLIC' });
    const aliceToken = aliceLogin.body.data.accessToken as string;

    // PUBLIC user sees ONLY assigned leads
    const aliceList = await request(app)
      .get('/api/v1/leads')
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(aliceList.status).toBe(200);
    expect(aliceList.body.data).toHaveLength(1);
    expect(aliceList.body.data[0].id).toBe(leadForAlice.id);

    // PUBLIC user cannot access unassigned lead by ID -> 403
    const aliceReadUnassigned = await request(app)
      .get(`/api/v1/leads/${leadUnassigned.id}`)
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(aliceReadUnassigned.status).toBe(403);

    // PUBLIC user CANNOT assign/reassign via PATCH /leads/:id/assign -> 403
    const aliceAssignEndpoint = await request(app)
      .patch(`/api/v1/leads/${leadForAlice.id}/assign`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ assignedToId: bobUser.id });
    expect(aliceAssignEndpoint.status).toBe(403);

    // PUBLIC user CANNOT assign/reassign via PATCH /leads/:id body -> 403
    const aliceAssignViaPatch = await request(app)
      .patch(`/api/v1/leads/${leadForAlice.id}`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ assignedToId: aliceUser.id });
    expect(aliceAssignViaPatch.status).toBe(403);

    // PUBLIC user CAN update permitted status on their own assigned lead -> 200
    const aliceUpdateStatus = await request(app)
      .patch(`/api/v1/leads/${leadForAlice.id}`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ status: 'CONTACTED' });
    expect(aliceUpdateStatus.status).toBe(200);
    expect(aliceUpdateStatus.body.data.status).toBe('CONTACTED');

    // PUBLIC user CANNOT access admin endpoints (users, billing, create lead, delete lead) -> 403
    expect(
      (await request(app).get('/api/v1/users').set('Authorization', `Bearer ${aliceToken}`)).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/billing/summary').set('Authorization', `Bearer ${aliceToken}`))
        .status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/v1/leads')
          .set('Authorization', `Bearer ${aliceToken}`)
          .send({
            companyName: 'Unauthorized Lead',
            domain: 'unauth.example.com',
            contactEmail: 'hi@unauth.example.com',
          })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .delete(`/api/v1/leads/${leadForAlice.id}`)
          .set('Authorization', `Bearer ${aliceToken}`)
      ).status,
    ).toBe(403);

    // ADMIN sees ALL leads and ALL public users, and can assign & reassign leads cleanly
    const adminLeads = await request(app)
      .get('/api/v1/leads')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminLeads.status).toBe(200);
    expect(adminLeads.body.data).toHaveLength(2);

    const adminUsers = await request(app)
      .get('/api/v1/users')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminUsers.status).toBe(200);
    expect(adminUsers.body.data).toHaveLength(3);

    const reassigned = await request(app)
      .patch(`/api/v1/leads/${leadForAlice.id}/assign`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ assignedToId: bobUser.id });
    expect(reassigned.status).toBe(200);
    expect(reassigned.body.data.assignedToId).toBe(bobUser.id);
  });

  it('allows ADMIN to edit and safely delete PUBLIC users while blocking PUBLIC callers and protecting the single ADMIN', async () => {
    const { app, adminUser, aliceUser, bobUser, leadForAlice } = await createTestHarness();

    const adminLogin = await request(app).post('/api/v1/auth/login').send({
      email: adminUser.email,
      password: 'admin@123',
      portal: 'ADMIN',
    });
    const adminToken = adminLogin.body.data.accessToken as string;

    const aliceLogin = await request(app).post('/api/v1/auth/login').send({
      email: aliceUser.email,
      password: 'PublicUser123!',
      portal: 'PUBLIC',
    });
    const aliceToken = aliceLogin.body.data.accessToken as string;

    // PUBLIC user cannot PATCH or DELETE users -> 403
    expect(
      (
        await request(app)
          .patch(`/api/v1/users/${bobUser.id}`)
          .set('Authorization', `Bearer ${aliceToken}`)
          .send({ name: 'Hacked Bob' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .delete(`/api/v1/users/${bobUser.id}`)
          .set('Authorization', `Bearer ${aliceToken}`)
      ).status,
    ).toBe(403);

    // ADMIN cannot escalate a PUBLIC user to ADMIN -> 403
    const escalateRes = await request(app)
      .patch(`/api/v1/users/${bobUser.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'ADMIN' });
    expect(escalateRes.status).toBe(403);
    expect(escalateRes.body.error.code).toBe('SINGLE_ADMIN_VIOLATION');

    // ADMIN cannot change designated admin email or delete the designated admin -> 403
    const adminEmailChange = await request(app)
      .patch(`/api/v1/users/${adminUser.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'other@example.com' });
    expect(adminEmailChange.status).toBe(403);

    const deleteAdminRes = await request(app)
      .delete(`/api/v1/users/${adminUser.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(deleteAdminRes.status).toBe(403);
    expect(deleteAdminRes.body.error.code).toBe('SINGLE_ADMIN_VIOLATION');

    // ADMIN updates Bob's name and email cleanly
    const updatedBob = await request(app)
      .patch(`/api/v1/users/${bobUser.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Robert Public', email: 'robert@example.com' });
    expect(updatedBob.status).toBe(200);
    expect(updatedBob.body.data.name).toBe('Robert Public');
    expect(updatedBob.body.data.email).toBe('robert@example.com');
    expect(updatedBob.body.data.role).toBe('PUBLIC');

    // ADMIN safely deletes Alice -> 204 and her assigned lead remains preserved (unassigned, never deleted)
    const delAlice = await request(app)
      .delete(`/api/v1/users/${aliceUser.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delAlice.status).toBe(204);

    const remainingLead = await request(app)
      .get(`/api/v1/leads/${leadForAlice.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(remainingLead.status).toBe(200);
    expect(remainingLead.body.data.assignedToId).toBeNull();
  });
});
