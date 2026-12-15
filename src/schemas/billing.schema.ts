import { PlanTier } from '@prisma/client';
import { z } from 'zod';
import { sanitizePlainText } from '../utils/sanitize';

export type CreditPackId = 'STARTER_50' | 'GROWTH_200' | 'AGENCY_500';

export interface CreditPackDefinition {
  readonly id: CreditPackId;
  readonly name: string;
  readonly description: string;
  readonly credits: number;
  readonly amountCents: number;
  readonly currency: 'usd';
  readonly planTier: PlanTier;
}

/**
 * Server-authoritative credit pack catalog.
 * Client requests select ONLY `packId`; pricing, currency, and credit counts
 * are never accepted from client payloads.
 */
export const CREDIT_PACK_CATALOG: Readonly<Record<CreditPackId, CreditPackDefinition>> = {
  STARTER_50: {
    id: 'STARTER_50',
    name: 'Starter Audit Pack',
    description: '50 live domain audits with SSL, PageSpeed Insights & Redis caching',
    credits: 50,
    amountCents: 1900,
    currency: 'usd',
    planTier: PlanTier.PRO,
  },
  GROWTH_200: {
    id: 'GROWTH_200',
    name: 'Growth Agency Pack',
    description: '200 live domain audits for active outbound B2B agency teams',
    credits: 200,
    amountCents: 4900,
    currency: 'usd',
    planTier: PlanTier.PRO,
  },
  AGENCY_500: {
    id: 'AGENCY_500',
    name: 'Enterprise Agency Pack',
    description: '500 live domain audits + Enterprise tier upgrade',
    credits: 500,
    amountCents: 9900,
    currency: 'usd',
    planTier: PlanTier.ENTERPRISE,
  },
};

export const CREDIT_PACK_LIST: ReadonlyArray<CreditPackDefinition> = [
  CREDIT_PACK_CATALOG.STARTER_50,
  CREDIT_PACK_CATALOG.GROWTH_200,
  CREDIT_PACK_CATALOG.AGENCY_500,
];

const emptyStringToUndefined = (value: unknown): unknown => {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
};

export const creditPackIdSchema = z.enum(['STARTER_50', 'GROWTH_200', 'AGENCY_500']);

export const createCheckoutBodySchema = z
  .object({
    packId: creditPackIdSchema,
  })
  .strict();

export const checkoutSessionParamsSchema = z
  .object({
    sessionId: z
      .string()
      .trim()
      .min(5, 'Checkout sessionId is required')
      .max(200, 'Checkout sessionId is too long'),
  })
  .strict();

export const billingPaginationQuerySchema = z
  .object({
    page: z.preprocess(
      emptyStringToUndefined,
      z.coerce.number().int().min(1, 'page must be at least 1').default(1),
    ),
    limit: z.preprocess(
      emptyStringToUndefined,
      z.coerce
        .number()
        .int()
        .min(1, 'limit must be at least 1')
        .max(100, 'limit must be at most 100')
        .default(20),
    ),
  })
  .strict();

export const quotaOverrideBodySchema = z
  .object({
    auditCredits: z
      .number()
      .int('auditCredits must be an integer')
      .min(0, 'auditCredits cannot be negative')
      .max(100_000, 'auditCredits cannot exceed 100,000'),
    planTier: z.enum(['STARTER', 'PRO', 'ENTERPRISE']).optional(),
    reasonNote: z
      .string()
      .trim()
      .max(200, 'reasonNote must be at most 200 characters')
      .transform(sanitizePlainText)
      .refine((val) => val.length > 0, 'reasonNote cannot be empty')
      .optional(),
  })
  .strict();

export type CreateCheckoutBody = z.infer<typeof createCheckoutBodySchema>;
export type CheckoutSessionParams = z.infer<typeof checkoutSessionParamsSchema>;
export type BillingPaginationQuery = z.infer<typeof billingPaginationQuerySchema>;
export type QuotaOverrideBody = z.infer<typeof quotaOverrideBodySchema>;

