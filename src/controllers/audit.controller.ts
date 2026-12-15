import type { Request, Response } from 'express';
import { requireAuthUser } from '../middlewares/auth.middleware';
import {
  getValidatedBody,
  getValidatedParams,
  getValidatedQuery,
} from '../middlewares/validate.middleware';
import {
  bulkAuditBodySchema,
  runAuditQuerySchema,
  sendEmailBodySchema,
} from '../schemas/audit.schema';
import { leadIdParamsSchema } from '../schemas/lead.schema';
import type { AuditEngineService } from '../services/auditEngine.service';
import type { MailService } from '../services/mail.service';

export function createAuditController(params: {
  readonly auditEngineService: AuditEngineService;
  readonly mailService: MailService;
}) {
  const { auditEngineService, mailService } = params;

  return {
    runSingleAudit: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const routeParams = getValidatedParams(req, leadIdParamsSchema);
      const query = getValidatedQuery(req, runAuditQuerySchema);

      const result = await auditEngineService.runSingleAudit(
        authUser,
        routeParams.id,
        query.forceRefresh,
      );

      res.status(200).json({
        success: true,
        data: result,
      });
    },

    runBulkAudit: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const body = getValidatedBody(req, bulkAuditBodySchema);

      const summary = await auditEngineService.runBulkAudit(authUser, body);

      res.status(200).json({
        success: true,
        data: summary,
      });
    },

    sendAuditEmail: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const routeParams = getValidatedParams(req, leadIdParamsSchema);
      const body = getValidatedBody(req, sendEmailBodySchema);

      const delivery = await mailService.sendAuditEmail(authUser, routeParams.id, body);

      res.status(200).json({
        success: true,
        data: delivery,
      });
    },
  };
}

export type AuditController = ReturnType<typeof createAuditController>;
