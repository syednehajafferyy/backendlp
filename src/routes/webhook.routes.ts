import { Router } from 'express';
import type { BillingController } from '../controllers/billing.controller';
import { asyncHandler } from '../utils/asyncHandler';

export function createWebhookRouter(billingController: BillingController): Router {
  const router = Router();

  // Mounted in app.ts under /api/v1/webhooks with express.raw() BEFORE express.json()
  router.post('/stripe', asyncHandler(billingController.handleStripeWebhook));

  return router;
}

