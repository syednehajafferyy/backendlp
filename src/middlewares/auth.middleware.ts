import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AuthenticatedUser } from '../types/express';
import { ApiError } from '../utils/ApiError';
import { verifyAccessToken } from '../utils/auth';

export function createAuthMiddleware(accessSecret: string): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const authHeader = req.header('authorization');
    if (!authHeader) {
      next(ApiError.unauthorized('Authorization header is required', 'UNAUTHORIZED'));
      return;
    }

    const parts = authHeader.trim().split(/\s+/);
    if (parts.length !== 2 || parts[0]?.toLowerCase() !== 'bearer' || !parts[1]) {
      next(
        ApiError.unauthorized(
          'Authorization header must use Bearer token format',
          'INVALID_AUTH_HEADER',
        ),
      );
      return;
    }

    try {
      const payload = verifyAccessToken(parts[1], accessSecret);
      req.user = {
        id: payload.sub,
        email: payload.email,
        role: payload.role,
        workspaceId: payload.workspaceId,
      };
      next();
    } catch (err: unknown) {
      next(err);
    }
  };
}

export function requireAuthUser(req: Request): AuthenticatedUser {
  if (!req.user) {
    throw ApiError.unauthorized('Authentication required', 'UNAUTHORIZED');
  }
  return req.user;
}

