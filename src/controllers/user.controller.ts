import type { Request, Response } from 'express';
import { requireAuthUser } from '../middlewares/auth.middleware';
import { getValidatedBody, getValidatedParams } from '../middlewares/validate.middleware';
import {
  createWorkspaceUserBodySchema,
  userIdParamsSchema,
} from '../schemas/auth.schema';
import type { AuthService } from '../services/auth.service';

export function createUserController(authService: AuthService) {
  return {
    list: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const users = await authService.listWorkspaceUsers(authUser.workspaceId);

      res.status(200).json({
        success: true,
        data: users,
      });
    },

    getById: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const params = getValidatedParams(req, userIdParamsSchema);
      const user = await authService.getWorkspaceUserById(params.id, authUser.workspaceId);

      res.status(200).json({
        success: true,
        data: user,
      });
    },

    create: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const body = getValidatedBody(req, createWorkspaceUserBodySchema);
      const created = await authService.createWorkspaceUser(authUser.workspaceId, body);

      res.status(201).json({
        success: true,
        data: created,
      });
    },
  };
}

export type UserController = ReturnType<typeof createUserController>;
