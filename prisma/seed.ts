import 'dotenv/config';
import bcrypt from 'bcryptjs';
import {
  CreditTransactionReason,
  LeadStatus,
  PlanTier,
  PrismaClient,
  UserRole,
} from '@prisma/client';
import { assertAllowedDatabaseTarget } from '../src/utils/dbSafety';

import {
  DESIGNATED_ADMIN_DISPLAY_NAME,
  DESIGNATED_ADMIN_EMAIL,
  getDesignatedAdminPasswordHash,
} from '../src/config/roles';

const BCRYPT_ROUNDS = 12;

export const SEED_WORKSPACE_SLUG = 'leadpulse-demo-agency';

export const SEED_CREDENTIALS = {
  admin: {
    name: DESIGNATED_ADMIN_DISPLAY_NAME,
    email: DESIGNATED_ADMIN_EMAIL,
    role: UserRole.ADMIN,
  },
  publicPrimary: {
    name: 'Bilal Hassan (Public)',
    email: 'manager@leadpulse.local',
    password: 'ManagerPassword123!',
    role: UserRole.PUBLIC,
  },
  publicSecondary: {
    name: 'Sana Malik (Public)',
    email: 'agent@leadpulse.local',
    password: 'AgentPassword123!',
    role: UserRole.PUBLIC,
  },
} as const;

interface SeedLeadDefinition {
  readonly companyName: string;
  readonly domain: string;
  readonly contactEmail: string;
  readonly status: LeadStatus;
  readonly score: number;
  readonly assigneeKey: 'admin' | 'manager' | 'agent' | null;
  readonly sampleAudit?: {
    readonly performanceScore: number;
    readonly seoScore: number;
    readonly sslValid: boolean;
    readonly httpStatus: number;
    readonly responseTimeMs: number;
  };
}

const SEED_LEADS: ReadonlyArray<SeedLeadDefinition> = [
  {
    companyName: 'Acme Academy Group',
    domain: 'acme-school.org',
    contactEmail: 'it-director@acme-school.org',
    status: LeadStatus.AUDITED,
    score: 74,
    assigneeKey: 'agent',
    sampleAudit: {
      performanceScore: 42,
      seoScore: 58,
      sslValid: true,
      httpStatus: 200,
      responseTimeMs: 1620,
    },
  },
  {
    companyName: 'Northstar Dental Clinics',
    domain: 'northstardental.example.com',
    contactEmail: 'ops@northstardental.example.com',
    status: LeadStatus.CONTACTED,
    score: 82,
    assigneeKey: 'agent',
    sampleAudit: {
      performanceScore: 31,
      seoScore: 54,
      sslValid: false,
      httpStatus: 200,
      responseTimeMs: 1890,
    },
  },
  {
    companyName: 'Harbor Logistics Partners',
    domain: 'harborlogistics.example.com',
    contactEmail: 'vp-growth@harborlogistics.example.com',
    status: LeadStatus.NEW,
    score: 0,
    assigneeKey: 'agent',
  },
  {
    companyName: 'Summit Legal Advisory',
    domain: 'summitlegal.example.com',
    contactEmail: 'managing.partner@summitlegal.example.com',
    status: LeadStatus.AUDITED,
    score: 63,
    assigneeKey: 'agent',
    sampleAudit: {
      performanceScore: 55,
      seoScore: 62,
      sslValid: true,
      httpStatus: 200,
      responseTimeMs: 1120,
    },
  },
  {
    companyName: 'Beacon Health Systems',
    domain: 'beaconhealth.example.org',
    contactEmail: 'digital@beaconhealth.example.org',
    status: LeadStatus.CONVERTED,
    score: 88,
    assigneeKey: 'agent',
    sampleAudit: {
      performanceScore: 26,
      seoScore: 48,
      sslValid: false,
      httpStatus: 200,
      responseTimeMs: 2150,
    },
  },
  {
    companyName: 'Crescent Manufacturing Co.',
    domain: 'crescentmfg.example.com',
    contactEmail: 'sales@crescentmfg.example.com',
    status: LeadStatus.NEW,
    score: 0,
    assigneeKey: 'agent',
  },
  {
    companyName: 'Meridian Solar Engineering',
    domain: 'meridiansolar.example.io',
    contactEmail: 'marketing@meridiansolar.example.io',
    status: LeadStatus.CONTACTED,
    score: 69,
    assigneeKey: 'manager',
    sampleAudit: {
      performanceScore: 46,
      seoScore: 66,
      sslValid: true,
      httpStatus: 200,
      responseTimeMs: 1540,
    },
  },
  {
    companyName: 'Vanguard Accounting LLP',
    domain: 'vanguardcpa.example.com',
    contactEmail: 'partners@vanguardcpa.example.com',
    status: LeadStatus.NEW,
    score: 0,
    assigneeKey: 'manager',
  },
  {
    companyName: 'Redwood Commercial Realty',
    domain: 'redwoodrealty.example.com',
    contactEmail: 'broker@redwoodrealty.example.com',
    status: LeadStatus.AUDITED,
    score: 57,
    assigneeKey: 'manager',
    sampleAudit: {
      performanceScore: 60,
      seoScore: 68,
      sslValid: true,
      httpStatus: 200,
      responseTimeMs: 980,
    },
  },
  {
    companyName: 'Atlas Industrial Supply',
    domain: 'atlassupply.example.com',
    contactEmail: 'ecommerce@atlassupply.example.com',
    status: LeadStatus.CONVERTED,
    score: 91,
    assigneeKey: 'manager',
    sampleAudit: {
      performanceScore: 22,
      seoScore: 41,
      sslValid: false,
      httpStatus: 200,
      responseTimeMs: 2420,
    },
  },
  {
    companyName: 'Kestrel Biotech Labs',
    domain: 'kestrelbiotech.example.com',
    contactEmail: 'info@kestrelbiotech.example.com',
    status: LeadStatus.NEW,
    score: 0,
    assigneeKey: 'admin',
  },
  {
    companyName: 'BluePeak Hospitality Group',
    domain: 'bluepeakhospitality.example.com',
    contactEmail: 'gm@bluepeakhospitality.example.com',
    status: LeadStatus.AUDITED,
    score: 71,
    assigneeKey: 'admin',
    sampleAudit: {
      performanceScore: 44,
      seoScore: 60,
      sslValid: true,
      httpStatus: 200,
      responseTimeMs: 1710,
    },
  },
  {
    companyName: 'Silverline Auto Fleet',
    domain: 'silverlinefleet.example.com',
    contactEmail: 'fleet@silverlinefleet.example.com',
    status: LeadStatus.CONTACTED,
    score: 64,
    assigneeKey: 'admin',
    sampleAudit: {
      performanceScore: 51,
      seoScore: 63,
      sslValid: true,
      httpStatus: 200,
      responseTimeMs: 1280,
    },
  },
  {
    companyName: 'Clearwater FinTech Solutions',
    domain: 'clearwaterfintech.example.io',
    contactEmail: 'cto@clearwaterfintech.example.io',
    status: LeadStatus.NEW,
    score: 0,
    assigneeKey: null,
  },
  {
    companyName: 'Oakridge Charter Schools',
    domain: 'oakridgecharter.example.org',
    contactEmail: 'superintendent@oakridgecharter.example.org',
    status: LeadStatus.NEW,
    score: 0,
    assigneeKey: null,
  },
];

async function seed(): Promise<void> {
  const target = assertAllowedDatabaseTarget(process.env.DATABASE_URL);
  console.log(
    `[db:seed] Verified safe PostgreSQL target: ${target.host}:${target.port}/${target.database} (schema=${target.schema})`,
  );

  const prisma = new PrismaClient();
  try {
    const workspace = await prisma.workspace.upsert({
      where: { slug: SEED_WORKSPACE_SLUG },
      update: {
        name: 'LeadPulse Demo Agency',
      },
      create: {
        name: 'LeadPulse Demo Agency',
        slug: SEED_WORKSPACE_SLUG,
        auditCredits: 25,
        planTier: PlanTier.PRO,
      },
    });

    const existingStarterGrant = await prisma.creditTransaction.findFirst({
      where: {
        workspaceId: workspace.id,
        reason: CreditTransactionReason.STARTER_GRANT,
        referenceId: 'seed-initial-grant',
      },
    });

    if (!existingStarterGrant) {
      await prisma.creditTransaction.create({
        data: {
          workspaceId: workspace.id,
          delta: 25,
          reason: CreditTransactionReason.STARTER_GRANT,
          referenceId: 'seed-initial-grant',
        },
      });
    }

    const adminHash = getDesignatedAdminPasswordHash();
    const managerHash = await bcrypt.hash(SEED_CREDENTIALS.publicPrimary.password, BCRYPT_ROUNDS);
    const agentHash = await bcrypt.hash(SEED_CREDENTIALS.publicSecondary.password, BCRYPT_ROUNDS);

    const admin = await prisma.user.upsert({
      where: { email: SEED_CREDENTIALS.admin.email },
      update: {
        name: SEED_CREDENTIALS.admin.name,
        role: SEED_CREDENTIALS.admin.role,
        passwordHash: adminHash,
        isActive: true,
      },
      create: {
        workspaceId: workspace.id,
        name: SEED_CREDENTIALS.admin.name,
        email: SEED_CREDENTIALS.admin.email,
        passwordHash: adminHash,
        role: SEED_CREDENTIALS.admin.role,
        isActive: true,
      },
    });

    const manager = await prisma.user.upsert({
      where: { email: SEED_CREDENTIALS.publicPrimary.email },
      update: {
        name: SEED_CREDENTIALS.publicPrimary.name,
        role: SEED_CREDENTIALS.publicPrimary.role,
        isActive: true,
      },
      create: {
        workspaceId: workspace.id,
        name: SEED_CREDENTIALS.publicPrimary.name,
        email: SEED_CREDENTIALS.publicPrimary.email,
        passwordHash: managerHash,
        role: SEED_CREDENTIALS.publicPrimary.role,
        isActive: true,
      },
    });

    const agent = await prisma.user.upsert({
      where: { email: SEED_CREDENTIALS.publicSecondary.email },
      update: {
        name: SEED_CREDENTIALS.publicSecondary.name,
        role: SEED_CREDENTIALS.publicSecondary.role,
        isActive: true,
      },
      create: {
        workspaceId: workspace.id,
        name: SEED_CREDENTIALS.publicSecondary.name,
        email: SEED_CREDENTIALS.publicSecondary.email,
        passwordHash: agentHash,
        role: SEED_CREDENTIALS.publicSecondary.role,
        isActive: true,
      },
    });

    const userMap = {
      admin: admin.id,
      manager: manager.id,
      agent: agent.id,
    } as const;

    let createdLeadsCount = 0;
    let existingLeadsCount = 0;

    for (const def of SEED_LEADS) {
      const assignedToId = def.assigneeKey ? userMap[def.assigneeKey] : null;
      const existingLead = await prisma.lead.findFirst({
        where: {
          workspaceId: workspace.id,
          domain: def.domain,
        },
      });

      let leadId: string;
      if (existingLead) {
        existingLeadsCount += 1;
        leadId = existingLead.id;
      } else {
        const created = await prisma.lead.create({
          data: {
            workspaceId: workspace.id,
            companyName: def.companyName,
            domain: def.domain,
            contactEmail: def.contactEmail,
            status: def.status,
            score: def.score,
            assignedToId,
            createdById: manager.id,
          },
        });
        createdLeadsCount += 1;
        leadId = created.id;
      }

      if (def.sampleAudit) {
        const existingReport = await prisma.auditReport.findFirst({
          where: { leadId },
        });
        if (!existingReport) {
          await prisma.auditReport.create({
            data: {
              leadId,
              workspaceId: workspace.id,
              performanceScore: def.sampleAudit.performanceScore,
              seoScore: def.sampleAudit.seoScore,
              sslValid: def.sampleAudit.sslValid,
              httpStatus: def.sampleAudit.httpStatus,
              responseTimeMs: def.sampleAudit.responseTimeMs,
              fromCache: false,
              rawPayload: {
                seeded: true,
                domain: def.domain,
                note: 'Initial seeded audit snapshot',
              },
            },
          });
        }
      }
    }

    const totalUsers = await prisma.user.count({ where: { workspaceId: workspace.id } });
    const totalLeads = await prisma.lead.count({ where: { workspaceId: workspace.id } });

    console.log(
      `[db:seed] Complete — workspace="${workspace.name}", users=${totalUsers}, leads=${totalLeads} (created=${createdLeadsCount}, existing=${existingLeadsCount})`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

seed().catch((err: unknown) => {
  console.error('[db:seed] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});

