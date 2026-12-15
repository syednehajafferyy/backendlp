import type { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';
import { ZodError } from 'zod';
import { ApiError, type ApiErrorDetail, type ApiErrorDetails } from '../utils/ApiError';
import { logger as defaultLogger } from '../utils/logger';

interface PrismaKnownRequestErrorLike extends Error {
  readonly code: string;
  readonly meta?: Record<string, unknown>;
}

function isPrismaKnownRequestError(err: unknown): err is PrismaKnownRequestErrorLike {
  return (
    err instanceof Error &&
    'code' in err &&
    typeof err.code === 'string' &&
    /^P\d{4}$/.test(err.code)
  );
}

function isMalformedJsonError(err: unknown): boolean {
  return (
    err instanceof SyntaxError &&
    'status' in err &&
    err.status === 400 &&
    'body' in err
  );
}

function isPayloadTooLargeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const has413Status = 'status' in err && err.status === 413;
  const hasTooLargeType = 'type' in err && err.type === 'entity.too.large';
  return has413Status || hasTooLargeType;
}

function extractPrismaTarget(meta: Record<string, unknown> | undefined): string | undefined {
  if (!meta) return undefined;
  const target = meta.target;
  if (Array.isArray(target)) {
    const fields = target.filter((item): item is string => typeof item === 'string');
    return fields.length > 0 ? fields.join(', ') : undefined;
  }
  if (typeof target === 'string' && target.length > 0) {
    return target;
  }
  return undefined;
}

export function notFoundMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  next(ApiError.notFound(`Route not found: ${req.method} ${req.originalUrl}`, 'ROUTE_NOT_FOUND'));
}

export interface ErrorMiddlewareOptions {
  readonly logger?: Logger;
  readonly isProduction?: boolean;
}

interface NormalizedError {
  readonly statusCode: number;
  readonly code: string;
  readonly message: string;
  readonly details?: ApiErrorDetails;
}

function normalizeError(err: unknown, isProduction: boolean): NormalizedError {
  if (err instanceof ApiError) {
    return {
      statusCode: err.statusCode,
      code: err.code,
      message: err.message,
      details: err.details,
    };
  }

  if (err instanceof ZodError) {
    const details: ApiErrorDetail[] = err.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    return {
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details,
    };
  }

  if (err instanceof Error && err.name === 'TokenExpiredError') {
    return {
      statusCode: 401,
      code: 'TOKEN_EXPIRED',
      message: 'Authentication token has expired',
    };
  }

  if (
    err instanceof Error &&
    (err.name === 'JsonWebTokenError' || err.name === 'NotBeforeError')
  ) {
    return {
      statusCode: 401,
      code: 'INVALID_TOKEN',
      message: 'Invalid authentication token',
    };
  }

  if (isPrismaKnownRequestError(err)) {
    if (err.code === 'P2002') {
      const target = extractPrismaTarget(err.meta);
      return {
        statusCode: 409,
        code: 'CONFLICT',
        message: target
          ? `A record with this unique value already exists (${target})`
          : 'A record with this unique value already exists',
        details: target ? [{ path: target, message: 'Already exists' }] : undefined,
      };
    }

    if (err.code === 'P2025') {
      return {
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Requested record was not found',
      };
    }

    if (err.code === 'P2003') {
      return {
        statusCode: 400,
        code: 'FOREIGN_KEY_CONSTRAINT',
        message: 'Referenced record does not exist or cannot be modified',
      };
    }
  }

  if (isMalformedJsonError(err)) {
    return {
      statusCode: 400,
      code: 'INVALID_JSON',
      message: 'Request body contains malformed JSON',
    };
  }

  if (isPayloadTooLargeError(err)) {
    return {
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request payload exceeds the 100kb limit',
    };
  }

  const fallbackMessage =
    !isProduction && err instanceof Error && err.message
      ? err.message
      : 'An unexpected internal server error occurred';

  return {
    statusCode: 500,
    code: 'INTERNAL_SERVER_ERROR',
    message: fallbackMessage,
  };
}

export function createErrorMiddleware(
  options: ErrorMiddlewareOptions = {},
): ErrorRequestHandler {
  const log = options.logger ?? defaultLogger;
  const isProduction = options.isProduction ?? process.env.NODE_ENV === 'production';

  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const normalized = normalizeError(err, isProduction);
    const requestId = req.requestId || 'unknown';

    if (normalized.statusCode >= 500) {
      log.error(
        {
          requestId,
          statusCode: normalized.statusCode,
          code: normalized.code,
          method: req.method,
          path: req.originalUrl,
          err: err instanceof Error ? err : { message: String(err) },
        },
        'Unhandled server error',
      );
    } else {
      log.warn(
        {
          requestId,
          statusCode: normalized.statusCode,
          code: normalized.code,
          method: req.method,
          path: req.originalUrl,
        },
        normalized.message,
      );
    }

    const hasDetails = Array.isArray(normalized.details)
      ? normalized.details.length > 0
      : Boolean(normalized.details && Object.keys(normalized.details).length > 0);

    const errorBody: {
      code: string;
      message: string;
      details?: ApiErrorDetails;
    } = {
      code: normalized.code,
      message: normalized.message,
      ...(hasDetails && normalized.details ? { details: normalized.details } : {}),
    };

    res.status(normalized.statusCode).json({
      success: false,
      error: errorBody,
      requestId,
    });
  };
}
