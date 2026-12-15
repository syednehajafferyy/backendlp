import type { Request, Response } from 'express';
import { requireAuthUser } from '../middlewares/auth.middleware';
import {
  getValidatedBody,
  getValidatedParams,
  getValidatedQuery,
} from '../middlewares/validate.middleware';
import {
  billingPaginationQuerySchema,
  checkoutSessionParamsSchema,
  createCheckoutBodySchema,
  quotaOverrideBodySchema,
} from '../schemas/billing.schema';
import type { BillingService } from '../services/billing.service';
import { ApiError } from '../utils/ApiError';

export function createBillingController(billingService: BillingService) {
  return {
    getSummary: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const summary = await billingService.getSummary(authUser);

      res.status(200).json({
        success: true,
        data: summary,
      });
    },

    createCheckout: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const body = getValidatedBody(req, createCheckoutBodySchema);
      const checkout = await billingService.createCheckoutSession(authUser, body);

      res.status(200).json({
        success: true,
        data: checkout,
      });
    },

    getCheckoutSession: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const params = getValidatedParams(req, checkoutSessionParamsSchema);
      const session = await billingService.getCheckoutSessionStatus(
        authUser,
        params.sessionId,
      );

      res.status(200).json({
        success: true,
        data: session,
      });
    },

    listWebhooks: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const query = getValidatedQuery(req, billingPaginationQuerySchema);
      const result = await billingService.listWebhookLogs(authUser, query);

      res.status(200).json({
        success: true,
        data: result.data,
        meta: result.meta,
      });
    },

    listTransactions: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const query = getValidatedQuery(req, billingPaginationQuerySchema);
      const result = await billingService.listCreditTransactions(authUser, query);

      res.status(200).json({
        success: true,
        data: result.data,
        meta: result.meta,
      });
    },

    overrideQuota: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const body = getValidatedBody(req, quotaOverrideBodySchema);
      const workspace = await billingService.overrideWorkspaceQuota(authUser, body);

      res.status(200).json({
        success: true,
        data: workspace,
      });
    },

    handleStripeWebhook: async (req: Request, res: Response): Promise<void> => {
      if (!Buffer.isBuffer(req.body)) {
        throw ApiError.badRequest(
          'Webhook endpoint requires raw application/json payload buffer',
          'INVALID_WEBHOOK_PAYLOAD',
        );
      }

      const signatureHeader = req.header('stripe-signature');
      const outcome = await billingService.handleStripeWebhook(req.body, signatureHeader);

      res.status(200).json({
        success: true,
        data: outcome,
      });
    },
  };
}

export type BillingController = ReturnType<typeof createBillingController>;

