import { Router, type RequestHandler } from 'express';
import type { BillingController } from '../controllers/billing.controller';
import { authorizeRoles } from '../middlewares/rbac.middleware';
import { validate } from '../middlewares/validate.middleware';
import {
  billingPaginationQuerySchema,
  checkoutSessionParamsSchema,
  createCheckoutBodySchema,
  quotaOverrideBodySchema,
} from '../schemas/billing.schema';
import { asyncHandler } from '../utils/asyncHandler';

export interface BillingRouterDependencies {
  readonly controller: BillingController;
  readonly authenticate: RequestHandler;
}

export function createBillingRouter(deps: BillingRouterDependencies): Router {
  const router = Router();

  router.use(deps.authenticate);

  router.get(
    '/summary',
    authorizeRoles('ADMIN', 'MANAGER'),
    asyncHandler(deps.controller.getSummary),
  );

  router.post(
    '/checkout',
    authorizeRoles('ADMIN', 'MANAGER'),
    validate({ body: createCheckoutBodySchema }),
    asyncHandler(deps.controller.createCheckout),
  );

  router.get(
    '/checkout/:sessionId',
    authorizeRoles('ADMIN', 'MANAGER'),
    validate({ params: checkoutSessionParamsSchema }),
    asyncHandler(deps.controller.getCheckoutSession),
  );

  router.get(
    '/webhooks',
    authorizeRoles('ADMIN'),
    validate({ query: billingPaginationQuerySchema }),
    asyncHandler(deps.controller.listWebhooks),
  );

  router.get(
    '/transactions',
    authorizeRoles('ADMIN'),
    validate({ query: billingPaginationQuerySchema }),
    asyncHandler(deps.controller.listTransactions),
  );

  router.patch(
    '/quota',
    authorizeRoles('ADMIN'),
    validate({ body: quotaOverrideBodySchema }),
    asyncHandler(deps.controller.overrideQuota),
  );

  return router;
}

