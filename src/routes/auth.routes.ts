import { Router, type RequestHandler } from 'express';
import type { AuthController } from '../controllers/auth.controller';
import { validate } from '../middlewares/validate.middleware';
import { loginBodySchema, registerBodySchema } from '../schemas/auth.schema';
import { asyncHandler } from '../utils/asyncHandler';

export interface AuthRouterDependencies {
  readonly controller: AuthController;
  readonly authenticate: RequestHandler;
  readonly authRateLimiter: RequestHandler;
}

export function createAuthRouter(deps: AuthRouterDependencies): Router {
  const router = Router();

  router.post(
    '/register',
    deps.authRateLimiter,
    validate({ body: registerBodySchema }),
    asyncHandler(deps.controller.register),
  );

  router.post(
    '/login',
    deps.authRateLimiter,
    validate({ body: loginBodySchema }),
    asyncHandler(deps.controller.login),
  );

  router.get('/session', asyncHandler(deps.controller.session));

  router.post(
    '/refresh',
    deps.authRateLimiter,
    asyncHandler(deps.controller.refresh),
  );

  router.post('/logout', asyncHandler(deps.controller.logout));

  router.get('/me', deps.authenticate, asyncHandler(deps.controller.me));

  return router;
}

