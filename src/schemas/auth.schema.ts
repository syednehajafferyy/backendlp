import { z } from 'zod';
import { sanitizePlainText } from '../utils/sanitize';

const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters long')
  .max(128, 'Password must be at most 128 characters long')
  .refine((val) => /[A-Z]/.test(val), 'Password must include at least one uppercase letter')
  .refine((val) => /[a-z]/.test(val), 'Password must include at least one lowercase letter')
  .refine((val) => /[0-9]/.test(val), 'Password must include at least one digit');

const sanitizedNameSchema = z
  .string()
  .trim()
  .transform(sanitizePlainText)
  .refine((val) => val.length >= 2, 'Name must be at least 2 characters long')
  .refine((val) => val.length <= 120, 'Name must be at most 120 characters long');

export const registerBodySchema = z
  .object({
    name: sanitizedNameSchema,
    email: z.string().trim().toLowerCase().email('Must be a valid email address').max(255),
    password: passwordSchema,
    workspaceName: z
      .string()
      .trim()
      .transform(sanitizePlainText)
      .refine((val) => val.length >= 2, 'Workspace name must be at least 2 characters long')
      .refine((val) => val.length <= 120, 'Workspace name must be at most 120 characters long')
      .optional(),
  })
  .strict();

export const loginPortalSchema = z.enum(['ADMIN', 'PUBLIC']);

export const loginBodySchema = z
  .object({
    email: z.string().trim().toLowerCase().email('Must be a valid email address').max(255),
    password: z.string().min(1, 'Password is required').max(128),
    portal: loginPortalSchema.optional(),
  })
  .strict();

export const createWorkspaceUserBodySchema = z
  .object({
    name: sanitizedNameSchema,
    email: z.string().trim().toLowerCase().email('Must be a valid email address').max(255),
    password: passwordSchema,
    role: z.enum(['ADMIN', 'PUBLIC']).optional().default('PUBLIC'),
  })
  .strict();

export const updateWorkspaceUserBodySchema = z
  .object({
    name: sanitizedNameSchema.optional(),
    email: z.string().trim().toLowerCase().email('Must be a valid email address').max(255).optional(),
    password: passwordSchema.optional(),
    role: z.enum(['ADMIN', 'PUBLIC']).optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.name !== undefined ||
      data.email !== undefined ||
      data.password !== undefined ||
      data.role !== undefined,
    'At least one field must be provided to update a user',
  );

export const userIdParamsSchema = z
  .object({
    id: z.string().uuid('User ID must be a valid UUID'),
  })
  .strict();

export type RegisterBody = z.infer<typeof registerBodySchema>;
export type LoginBody = z.infer<typeof loginBodySchema>;
export type CreateWorkspaceUserBody = z.infer<typeof createWorkspaceUserBodySchema>;
export type UpdateWorkspaceUserBody = z.infer<typeof updateWorkspaceUserBodySchema>;
export type UserIdParams = z.infer<typeof userIdParamsSchema>;

