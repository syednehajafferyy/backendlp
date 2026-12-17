import type { Request, Response } from 'express';
import { requireAuthUser } from '../middlewares/auth.middleware';
import {
  getValidatedBody,
  getValidatedParams,
  getValidatedQuery,
} from '../middlewares/validate.middleware';
import {
  assignLeadBodySchema,
  createLeadBodySchema,
  leadIdParamsSchema,
  listLeadsQuerySchema,
  updateLeadBodySchema,
} from '../schemas/lead.schema';
import type { LeadService } from '../services/lead.service';

export function createLeadController(leadService: LeadService) {
  return {
    list: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const query = getValidatedQuery(req, listLeadsQuerySchema);
      const result = await leadService.listLeads(authUser, query);

      res.status(200).json({
        success: true,
        data: result.data,
        meta: result.meta,
      });
    },

    getById: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const params = getValidatedParams(req, leadIdParamsSchema);
      const lead = await leadService.getLeadById(authUser, params.id);

      res.status(200).json({
        success: true,
        data: lead,
      });
    },

    create: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const body = getValidatedBody(req, createLeadBodySchema);
      const lead = await leadService.createLead(authUser, body);

      res.status(201).json({
        success: true,
        data: lead,
      });
    },

    update: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const params = getValidatedParams(req, leadIdParamsSchema);
      const body = getValidatedBody(req, updateLeadBodySchema);
      const lead = await leadService.updateLead(authUser, params.id, body);

      res.status(200).json({
        success: true,
        data: lead,
      });
    },

    assign: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const params = getValidatedParams(req, leadIdParamsSchema);
      const body = getValidatedBody(req, assignLeadBodySchema);
      const lead = await leadService.assignLead(authUser, params.id, body.assignedToId);

      res.status(200).json({
        success: true,
        data: lead,
      });
    },

    remove: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const params = getValidatedParams(req, leadIdParamsSchema);
      await leadService.deleteLead(authUser, params.id);

      res.status(204).send();
    },
  };
}

export type LeadController = ReturnType<typeof createLeadController>;

