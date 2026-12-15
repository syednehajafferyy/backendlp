import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError, type ZodIssue, type ZodType, type ZodTypeDef } from 'zod';

export type AnyZodSchema<Output = unknown> = ZodType<Output, ZodTypeDef, unknown>;

export interface ValidationSchemas {
  readonly body?: AnyZodSchema;
  readonly query?: AnyZodSchema;
  readonly params?: AnyZodSchema;
}

export function validate(schemas: ValidationSchemas): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const issues: ZodIssue[] = [];
    const validated: { body?: unknown; query?: unknown; params?: unknown } = {
      ...(req.validated ?? {}),
    };

    if (schemas.params) {
      const parsed = schemas.params.safeParse(req.params);
      if (!parsed.success) {
        issues.push(
          ...parsed.error.issues.map((issue) => ({
            ...issue,
            path: ['params', ...issue.path],
          })),
        );
      } else {
        validated.params = parsed.data;
      }
    }

    if (schemas.query) {
      const parsed = schemas.query.safeParse(req.query);
      if (!parsed.success) {
        issues.push(
          ...parsed.error.issues.map((issue) => ({
            ...issue,
            path: ['query', ...issue.path],
          })),
        );
      } else {
        validated.query = parsed.data;
      }
    }

    if (schemas.body) {
      const parsed = schemas.body.safeParse(req.body);
      if (!parsed.success) {
        issues.push(
          ...parsed.error.issues.map((issue) => ({
            ...issue,
            path: ['body', ...issue.path],
          })),
        );
      } else {
        validated.body = parsed.data;
        req.body = parsed.data;
      }
    }

    if (issues.length > 0) {
      next(new ZodError(issues));
      return;
    }

    req.validated = validated;
    next();
  };
}

export function getValidatedBody<T>(req: Request, schema: AnyZodSchema<T>): T {
  return schema.parse(req.validated?.body ?? req.body);
}

export function getValidatedQuery<T>(req: Request, schema: AnyZodSchema<T>): T {
  return schema.parse(req.validated?.query ?? req.query);
}

export function getValidatedParams<T>(req: Request, schema: AnyZodSchema<T>): T {
  return schema.parse(req.validated?.params ?? req.params);
}

