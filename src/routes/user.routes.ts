import { Router, type RequestHandler } from 'express';
import type { UserController } from '../controllers/user.controller';
import { authorizeRoles } from '../middlewares/rbac.middleware';
import { validate } from '../middlewares/validate.middleware';
import {
  createWorkspaceUserBodySchema,
  userIdParamsSchema,
} from '../schemas/auth.schema';
import { asyncHandler } from '../utils/asyncHandler';

export interface UserRouterDependencies {
  readonly controller: UserController;
  readonly authenticate: RequestHandler;
}

export function createUserRouter(deps: UserRouterDependencies): Router {
  const router = Router();

  router.use(deps.authenticate);

  router.get(
    '/',
    authorizeRoles('ADMIN', 'MANAGER'),
    asyncHandler(deps.controller.list),
  );

  router.get(
    '/:id',
    authorizeRoles('ADMIN', 'MANAGER'),
    validate({ params: userIdParamsSchema }),
    asyncHandler(deps.controller.getById),
  );

  router.post(
    '/',
    authorizeRoles('ADMIN'),
    validate({ body: createWorkspaceUserBodySchema }),
    asyncHandler(deps.controller.create),
  );

  return router;
}

