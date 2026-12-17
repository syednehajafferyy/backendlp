import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { resolveAuthoritativeUserRole } from '../config/roles';
import type { PublicUserRecord } from '../models/user.model';
import type { AuthenticatedUser } from '../types/express';
import { ApiError } from '../utils/ApiError';
import { verifyAccessToken } from '../utils/auth';

export interface AuthUserLookup {
  findPublicById(id: string): Promise<PublicUserRecord | null>;
}

/**
 * Verifies the Bearer Access JWT and, when connected to the User model,
 * resolves the user's live role and active status directly from PostgreSQL
 * while enforcing the single designated admin invariant.
 */
export function createAuthMiddleware(
  accessSecret: string,
  userLookup?: AuthUserLookup,
): RequestHandler {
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

    let payload: ReturnType<typeof verifyAccessToken>;
    try {
      payload = verifyAccessToken(parts[1], accessSecret);
    } catch (err: unknown) {
      next(err);
      return;
    }

    if (!userLookup) {
      req.user = {
        id: payload.sub,
        email: payload.email,
        role: resolveAuthoritativeUserRole(payload.email, payload.role),
        workspaceId: payload.workspaceId,
      };
      next();
      return;
    }

    void userLookup
      .findPublicById(payload.sub)
      .then((dbUser) => {
        if (!dbUser) {
          next(ApiError.unauthorized('Authenticated account no longer exists', 'UNAUTHORIZED'));
          return;
        }
        if (!dbUser.isActive) {
          next(ApiError.forbidden('User account is deactivated', 'ACCOUNT_INACTIVE'));
          return;
        }

        req.user = {
          id: dbUser.id,
          email: dbUser.email,
          role: resolveAuthoritativeUserRole(dbUser.email, dbUser.role),
          workspaceId: dbUser.workspaceId,
        };
        next();
      })
      .catch((err: unknown) => {
        next(err);
      });
  };
}

export function requireAuthUser(req: Request): AuthenticatedUser {
  if (!req.user) {
    throw ApiError.unauthorized('Authentication required', 'UNAUTHORIZED');
  }
  return req.user;
}
