import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { UserRole } from '../types/express';
import { ApiError } from '../utils/ApiError';

export function authorizeRoles(...allowedRoles: ReadonlyArray<UserRole>): RequestHandler {
  const roleSet = new Set<UserRole>(allowedRoles);

  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(ApiError.unauthorized('Authentication required', 'UNAUTHORIZED'));
      return;
    }

    if (!roleSet.has(req.user.role)) {
      next(
        ApiError.forbidden(
          `Role "${req.user.role}" is not permitted to perform this action`,
          'FORBIDDEN',
        ),
      );
      return;
    }

    next();
  };
}

