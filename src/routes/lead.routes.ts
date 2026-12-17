import { Router, type RequestHandler } from 'express';
import type { AuditController } from '../controllers/audit.controller';
import type { LeadController } from '../controllers/lead.controller';
import { authorizeRoles } from '../middlewares/rbac.middleware';
import { validate } from '../middlewares/validate.middleware';
import {
  bulkAuditBodySchema,
  runAuditQuerySchema,
  sendEmailBodySchema,
} from '../schemas/audit.schema';
import {
  assignLeadBodySchema,
  createLeadBodySchema,
  leadIdParamsSchema,
  listLeadsQuerySchema,
  updateLeadBodySchema,
} from '../schemas/lead.schema';
import { asyncHandler } from '../utils/asyncHandler';

export interface LeadRouterDependencies {
  readonly controller: LeadController;
  readonly auditController: AuditController;
  readonly authenticate: RequestHandler;
  readonly auditRateLimiter: RequestHandler;
}

export function createLeadRouter(deps: LeadRouterDependencies): Router {
  const router = Router();

  router.use(deps.authenticate);

  router.get(
    '/',
    authorizeRoles('ADMIN', 'PUBLIC'),
    validate({ query: listLeadsQuerySchema }),
    asyncHandler(deps.controller.list),
  );

  router.post(
    '/',
    authorizeRoles('ADMIN'),
    validate({ body: createLeadBodySchema }),
    asyncHandler(deps.controller.create),
  );

  // Static route MUST be registered before /:id param routes
  router.post(
    '/bulk-audit',
    authorizeRoles('ADMIN'),
    deps.auditRateLimiter,
    validate({ body: bulkAuditBodySchema }),
    asyncHandler(deps.auditController.runBulkAudit),
  );

  router.get(
    '/:id',
    authorizeRoles('ADMIN', 'PUBLIC'),
    validate({ params: leadIdParamsSchema }),
    asyncHandler(deps.controller.getById),
  );

  router.patch(
    '/:id',
    authorizeRoles('ADMIN', 'PUBLIC'),
    validate({ params: leadIdParamsSchema, body: updateLeadBodySchema }),
    asyncHandler(deps.controller.update),
  );

  // Dedicated ADMIN-only lead assignment / reassignment endpoint
  router.patch(
    '/:id/assign',
    authorizeRoles('ADMIN'),
    validate({ params: leadIdParamsSchema, body: assignLeadBodySchema }),
    asyncHandler(deps.controller.assign),
  );

  router.delete(
    '/:id',
    authorizeRoles('ADMIN'),
    validate({ params: leadIdParamsSchema }),
    asyncHandler(deps.controller.remove),
  );

  router.post(
    '/:id/run-audit',
    authorizeRoles('ADMIN', 'PUBLIC'),
    deps.auditRateLimiter,
    validate({ params: leadIdParamsSchema, query: runAuditQuerySchema }),
    asyncHandler(deps.auditController.runSingleAudit),
  );

  router.post(
    '/:id/send-email',
    authorizeRoles('ADMIN', 'PUBLIC'),
    validate({ params: leadIdParamsSchema, body: sendEmailBodySchema }),
    asyncHandler(deps.auditController.sendAuditEmail),
  );

  return router;
}
