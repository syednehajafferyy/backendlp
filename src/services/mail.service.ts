import { LeadStatus } from '@prisma/client';
import nodemailer from 'nodemailer';
import type { Logger } from 'pino';
import type { AppEnv } from '../config/env';
import { toLeadDto, type LeadDto, type ModelsRegistry } from '../models';
import type { SendEmailBody } from '../schemas/audit.schema';
import type { AuthenticatedUser } from '../types/express';
import { ApiError } from '../utils/ApiError';
import {
  renderAuditOutreachEmail,
  type AuditEmailFindingSummary,
} from '../utils/emailTemplate';
import { logger as defaultLogger } from '../utils/logger';
import { sanitizeHeaderValue } from '../utils/sanitize';
import { assertLeadAccess } from './lead.service';

export interface OutgoingMailPayload {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

export interface MailDeliveryReceipt {
  readonly messageId: string;
  readonly previewUrl: string | null;
}

export interface MailTransportAdapter {
  sendMail(payload: OutgoingMailPayload): Promise<MailDeliveryReceipt>;
}

export interface SendAuditEmailResult {
  readonly lead: LeadDto;
  readonly recipientEmail: string;
  readonly subject: string;
  readonly messageId: string;
  readonly previewUrl: string | null;
}

export interface MailServiceDependencies {
  readonly models: ModelsRegistry;
  readonly env: AppEnv;
  readonly logger?: Logger;
  readonly transport?: MailTransportAdapter;
}

function createNodemailerTransport(env: AppEnv): MailTransportAdapter {
  if (
    !env.integrations.smtpConfigured ||
    !env.SMTP_HOST ||
    !env.SMTP_PORT ||
    !env.SMTP_USER ||
    !env.SMTP_PASS
  ) {
    throw ApiError.badGateway(
      'SMTP email delivery is not configured on this server',
      'SMTP_NOT_CONFIGURED',
    );
  }

  const transporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_PORT === 465,
    auth: {
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
    },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });

  return {
    async sendMail(payload: OutgoingMailPayload): Promise<MailDeliveryReceipt> {
      const info = await transporter.sendMail({
        from: payload.from,
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
      });

      const preview = nodemailer.getTestMessageUrl(info);
      return {
        messageId: info.messageId,
        previewUrl: typeof preview === 'string' ? preview : null,
      };
    },
  };
}

function extractGeminiEmailContext(rawPayload: unknown): {
  readonly auditEngine: 'GEMINI' | 'PAGESPEED';
  readonly aiSummary: string | null;
  readonly aiOutreachAngle: string | null;
  readonly aiFindings: ReadonlyArray<AuditEmailFindingSummary>;
} {
  if (typeof rawPayload !== 'object' || rawPayload === null || Array.isArray(rawPayload)) {
    return { auditEngine: 'PAGESPEED', aiSummary: null, aiOutreachAngle: null, aiFindings: [] };
  }
  const rec = rawPayload as Record<string, unknown>;
  const auditEngine = rec.auditEngine === 'GEMINI' ? 'GEMINI' : 'PAGESPEED';
  const ai =
    typeof rec.aiAnalysis === 'object' && rec.aiAnalysis !== null && !Array.isArray(rec.aiAnalysis)
      ? (rec.aiAnalysis as Record<string, unknown>)
      : null;

  if (!ai || ai.status !== 'COMPLETED') {
    return { auditEngine, aiSummary: null, aiOutreachAngle: null, aiFindings: [] };
  }

  const aiSummary = typeof ai.summary === 'string' ? ai.summary : null;
  const aiOutreachAngle = typeof ai.outreachAngle === 'string' ? ai.outreachAngle : null;
  const rawFindings = Array.isArray(ai.findings) ? ai.findings : [];
  const aiFindings: AuditEmailFindingSummary[] = [];

  for (const item of rawFindings) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const f = item as Record<string, unknown>;
    if (
      typeof f.category === 'string' &&
      typeof f.severity === 'string' &&
      typeof f.title === 'string' &&
      typeof f.evidence === 'string' &&
      typeof f.recommendation === 'string'
    ) {
      aiFindings.push({
        category: f.category,
        severity: f.severity,
        title: f.title,
        evidence: f.evidence,
        recommendation: f.recommendation,
      });
    }
  }

  return { auditEngine, aiSummary, aiOutreachAngle, aiFindings };
}

export function createMailService(deps: MailServiceDependencies) {
  const { models, env } = deps;
  const log = deps.logger ?? defaultLogger;

  let cachedTransport: MailTransportAdapter | null = deps.transport ?? null;

  function resolveTransport(): MailTransportAdapter {
    if (!cachedTransport) {
      cachedTransport = createNodemailerTransport(env);
    }
    return cachedTransport;
  }

  return {
    async sendAuditEmail(
      authUser: AuthenticatedUser,
      leadId: string,
      body: SendEmailBody = {},
    ): Promise<SendAuditEmailResult> {
      // 1. Workspace isolation + AGENT assignment enforcement
      const lead = await models.lead.findByIdInWorkspace(leadId, authUser.workspaceId);
      const accessibleLead = assertLeadAccess(lead, authUser);

      // 2. Require at least one persisted AuditReport before sending outreach email
      const latestAudit = await models.auditReport.findLatestByLeadInWorkspace(
        accessibleLead.id,
        authUser.workspaceId,
      );
      if (!latestAudit) {
        throw ApiError.badRequest(
          'Lead must have a completed domain audit before sending an outreach email',
          'LEAD_NOT_AUDITED',
        );
      }

      const workspace = await models.workspace.findById(authUser.workspaceId);
      const workspaceName = workspace?.name ?? 'LeadPulse Agency';

      const recipientEmail = sanitizeHeaderValue(
        body.recipientEmail ?? accessibleLead.contactEmail,
      );

      const geminiContext = extractGeminiEmailContext(latestAudit.rawPayload);

      const rendered = renderAuditOutreachEmail({
        workspaceName,
        companyName: accessibleLead.companyName,
        domain: accessibleLead.domain,
        performanceScore: latestAudit.performanceScore,
        seoScore: latestAudit.seoScore,
        sslValid: latestAudit.sslValid,
        httpStatus: latestAudit.httpStatus,
        responseTimeMs: latestAudit.responseTimeMs,
        opportunityScore: accessibleLead.score,
        executedAtIso: latestAudit.executedAt.toISOString(),
        customMessage: body.customMessage,
        auditEngine: geminiContext.auditEngine,
        aiSummary: geminiContext.aiSummary,
        aiOutreachAngle: geminiContext.aiOutreachAngle,
        aiFindings: geminiContext.aiFindings,
      });

      const transport = resolveTransport();

      let receipt: MailDeliveryReceipt;
      try {
        receipt = await transport.sendMail({
          from: sanitizeHeaderValue(env.SMTP_FROM),
          to: recipientEmail,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
        });
      } catch (err: unknown) {
        // Never log SMTP credentials or sensitive email body content
        log.error(
          {
            workspaceId: authUser.workspaceId,
            leadId: accessibleLead.id,
            error: err instanceof Error ? err.message : 'SMTP transport failure',
          },
          'SMTP outreach email delivery failed',
        );
        throw ApiError.badGateway(
          'Failed to deliver outreach email via SMTP server',
          'EMAIL_DELIVERY_FAILED',
        );
      }

      const updatedLead = await models.lead.updateInWorkspace(
        accessibleLead.id,
        authUser.workspaceId,
        {
          status: LeadStatus.CONTACTED,
        },
      );

      if (!updatedLead) {
        throw ApiError.notFound('Lead not found', 'LEAD_NOT_FOUND');
      }

      log.info(
        {
          workspaceId: authUser.workspaceId,
          leadId: accessibleLead.id,
          messageId: receipt.messageId,
        },
        'Outreach audit email delivered and lead transitioned to CONTACTED',
      );

      return {
        lead: toLeadDto(updatedLead),
        recipientEmail,
        subject: rendered.subject,
        messageId: receipt.messageId,
        previewUrl: receipt.previewUrl,
      };
    },
  };
}

export type MailService = ReturnType<typeof createMailService>;

