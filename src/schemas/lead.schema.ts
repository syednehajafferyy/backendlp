import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { sanitizePlainText } from '../utils/sanitize';

const HOSTNAME_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BLOCKED_HOSTNAMES = new Set<string>(['localhost', 'localhost.localdomain']);
const BLOCKED_SUFFIXES: ReadonlyArray<string> = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
];

/**
 * Normalizes a prospect domain (or URL containing a domain) into a lowercase
 * public hostname, rejecting IP literals, localhost, private suffixes, and invalid labels.
 */
export function normalizeAndValidateDomain(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 255 || /\s/.test(trimmed)) {
    return null;
  }

  let candidateUrl: URL;
  try {
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    candidateUrl = new URL(withScheme);
  } catch {
    return null;
  }

  if (candidateUrl.protocol !== 'http:' && candidateUrl.protocol !== 'https:') {
    return null;
  }
  if (candidateUrl.username || candidateUrl.password || candidateUrl.port) {
    return null;
  }

  const hostname = candidateUrl.hostname.toLowerCase().replace(/\.+$/, '');
  if (hostname.length < 4 || hostname.length > 253) {
    return null;
  }

  // Reject IPv4 / IPv6 literals (including bracketed IPv6)
  const unbracketed = hostname.replace(/^\[|\]$/g, '');
  if (ipaddr.isValid(unbracketed)) {
    return null;
  }

  if (BLOCKED_HOSTNAMES.has(hostname)) {
    return null;
  }
  if (BLOCKED_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    return null;
  }

  const labels = hostname.split('.');
  if (labels.length < 2) {
    return null;
  }

  for (const label of labels) {
    if (!HOSTNAME_LABEL_REGEX.test(label)) {
      return null;
    }
  }

  const tld = labels[labels.length - 1] ?? '';
  if (tld.length < 2 || /^\d+$/.test(tld)) {
    return null;
  }

  return hostname;
}

const emptyStringToUndefined = (value: unknown): unknown => {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
};

const companyNameSchema = z
  .string()
  .trim()
  .transform(sanitizePlainText)
  .refine((val) => val.length >= 2, 'Company name must be at least 2 characters long')
  .refine((val) => val.length <= 160, 'Company name must be at most 160 characters long');

const domainSchema = z
  .string()
  .trim()
  .min(4, 'Domain must be a valid public hostname')
  .max(255, 'Domain must be at most 255 characters long')
  .transform((val, ctx) => {
    const normalized = normalizeAndValidateDomain(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Domain must be a valid public hostname (IP addresses, localhost, and private/internal hosts are not allowed)',
      });
      return z.NEVER;
    }
    return normalized;
  });

const contactEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email('Contact email must be a valid email address')
  .max(255);

export const leadStatusSchema = z.enum(['NEW', 'AUDITED', 'CONTACTED', 'CONVERTED']);
export const leadSortFieldSchema = z.enum([
  'createdAt',
  'updatedAt',
  'score',
  'companyName',
  'status',
]);
export const sortOrderSchema = z.enum(['asc', 'desc']);

export const leadIdParamsSchema = z
  .object({
    id: z.string().uuid('Lead ID must be a valid UUID'),
  })
  .strict();

export const listLeadsQuerySchema = z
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
        .default(10),
    ),
    status: z.preprocess(emptyStringToUndefined, leadStatusSchema.optional()),
    minScore: z.preprocess(
      emptyStringToUndefined,
      z.coerce.number().int().min(0).max(100).optional(),
    ),
    search: z.preprocess(
      emptyStringToUndefined,
      z
        .string()
        .trim()
        .max(120, 'search must be at most 120 characters')
        .transform(sanitizePlainText)
        .refine((val) => val.length > 0, 'search cannot be empty')
        .optional(),
    ),
    assignedToId: z.preprocess(
      emptyStringToUndefined,
      z.string().uuid('assignedToId must be a valid UUID').optional(),
    ),
    sortBy: z.preprocess(
      emptyStringToUndefined,
      leadSortFieldSchema.default('createdAt'),
    ),
    sortOrder: z.preprocess(
      emptyStringToUndefined,
      sortOrderSchema.default('desc'),
    ),
  })
  .strict();

export const createLeadBodySchema = z
  .object({
    companyName: companyNameSchema,
    domain: domainSchema,
    contactEmail: contactEmailSchema,
    assignedToId: z.string().uuid('assignedToId must be a valid UUID').nullable().optional(),
  })
  .strict();

export const updateLeadBodySchema = z
  .object({
    companyName: companyNameSchema.optional(),
    domain: domainSchema.optional(),
    contactEmail: contactEmailSchema.optional(),
    status: leadStatusSchema.optional(),
    score: z.number().int().min(0).max(100).optional(),
    assignedToId: z.string().uuid('assignedToId must be a valid UUID').nullable().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one updatable field must be provided',
  });

export const assignLeadBodySchema = z
  .object({
    assignedToId: z.string().uuid('assignedToId must be a valid UUID').nullable(),
  })
  .strict();

export type LeadIdParams = z.infer<typeof leadIdParamsSchema>;
export type ListLeadsQuery = z.infer<typeof listLeadsQuerySchema>;
export type CreateLeadBody = z.infer<typeof createLeadBodySchema>;
export type UpdateLeadBody = z.infer<typeof updateLeadBodySchema>;
export type AssignLeadBody = z.infer<typeof assignLeadBodySchema>;

