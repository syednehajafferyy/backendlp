import { Router, type RequestHandler } from 'express';
import type { UserController } from '../controllers/user.controller';
import { authorizeRoles } from '../middlewares/rbac.middleware';
import { validate } from '../middlewares/validate.middleware';
import {
  createWorkspaceUserBodySchema,
  updateWorkspaceUserBodySchema,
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
    authorizeRoles('ADMIN'),
    asyncHandler(deps.controller.list),
  );

  router.get(
    '/:id',
    authorizeRoles('ADMIN'),
    validate({ params: userIdParamsSchema }),
    asyncHandler(deps.controller.getById),
  );

  router.post(
    '/',
    authorizeRoles('ADMIN'),
    validate({ body: createWorkspaceUserBodySchema }),
    asyncHandler(deps.controller.create),
  );

  router.patch(
    '/:id',
    authorizeRoles('ADMIN'),
    validate({ params: userIdParamsSchema, body: updateWorkspaceUserBodySchema }),
    asyncHandler(deps.controller.update),
  );

  router.delete(
    '/:id',
    authorizeRoles('ADMIN'),
    validate({ params: userIdParamsSchema }),
    asyncHandler(deps.controller.remove),
  );

  return router;
}

