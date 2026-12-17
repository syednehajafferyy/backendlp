import { Router } from 'express';
import type { Logger } from 'pino';
import type { AppEnv } from '../config/env';
import type { RedisManager } from '../config/redis';
import { createAuditController } from '../controllers/audit.controller';
import { createAuthController } from '../controllers/auth.controller';
import { createBillingController } from '../controllers/billing.controller';
import { createLeadController } from '../controllers/lead.controller';
import { createUserController } from '../controllers/user.controller';
import { createAuthMiddleware } from '../middlewares/auth.middleware';
import {
  createAuditRateLimiter,
  createAuthRateLimiter,
} from '../middlewares/rateLimit.middleware';
import type { ModelsRegistry } from '../models';
import {
  createAuditEngineService,
  type AuditEngineDependencies,
} from '../services/auditEngine.service';
import { createAuthService } from '../services/auth.service';
import {
  createBillingService,
  type StripeClientAdapter,
} from '../services/billing.service';
import { createLeadService } from '../services/lead.service';
import {
  createMailService,
  type MailTransportAdapter,
} from '../services/mail.service';
import { createAuthRouter } from './auth.routes';
import { createBillingRouter } from './billing.routes';
import { createLeadRouter } from './lead.routes';
import { createUserRouter } from './user.routes';
import { createWebhookRouter } from './webhook.routes';

export interface AuditEngineOverrides {
  readonly dnsLookup?: AuditEngineDependencies['dnsLookup'];
  readonly domainProbe?: AuditEngineDependencies['domainProbe'];
  readonly pageSpeedClient?: AuditEngineDependencies['pageSpeedClient'];
  readonly websiteSnapshotFetcher?: AuditEngineDependencies['websiteSnapshotFetcher'];
  readonly browserRenderer?: AuditEngineDependencies['browserRenderer'];
  readonly geminiAnalyzer?: AuditEngineDependencies['geminiAnalyzer'];
}

export interface ApiV1RouterDependencies {
  readonly env: AppEnv;
  readonly models: ModelsRegistry;
  readonly redis: RedisManager;
  readonly logger?: Logger;
  readonly auditOverrides?: AuditEngineOverrides;
  readonly mailTransport?: MailTransportAdapter;
  readonly stripeAdapter?: StripeClientAdapter;
}

export interface ApiV1Routers {
  readonly apiRouter: Router;
  readonly webhookRouter: Router;
}

export function createV1Routers(deps: ApiV1RouterDependencies): ApiV1Routers {
  const apiRouter = Router();

  const authenticate = createAuthMiddleware(deps.env.JWT_ACCESS_SECRET, deps.models.user);
  const authRateLimiter = createAuthRateLimiter({
    redis: deps.redis,
    enabled: deps.env.RATE_LIMIT_ENABLED,
    logger: deps.logger,
  });
  const auditRateLimiter = createAuditRateLimiter({
    redis: deps.redis,
    enabled: deps.env.RATE_LIMIT_ENABLED,
    logger: deps.logger,
  });

  const authService = createAuthService({
    models: deps.models,
    env: deps.env,
    logger: deps.logger,
  });
  const authController = createAuthController({
    authService,
    cookieSecure: deps.env.COOKIE_SECURE,
    cookieSameSite: deps.env.COOKIE_SAME_SITE,
  });

  const userController = createUserController(authService);

  const leadService = createLeadService(deps.models);
  const leadController = createLeadController(leadService);

  const auditEngineService = createAuditEngineService({
    models: deps.models,
    redis: deps.redis,
    env: deps.env,
    logger: deps.logger,
    dnsLookup: deps.auditOverrides?.dnsLookup,
    domainProbe: deps.auditOverrides?.domainProbe,
    pageSpeedClient: deps.auditOverrides?.pageSpeedClient,
    websiteSnapshotFetcher: deps.auditOverrides?.websiteSnapshotFetcher,
    browserRenderer: deps.auditOverrides?.browserRenderer,
    geminiAnalyzer: deps.auditOverrides?.geminiAnalyzer,
  });
  const mailService = createMailService({
    models: deps.models,
    env: deps.env,
    logger: deps.logger,
    transport: deps.mailTransport,
  });
  const auditController = createAuditController({
    auditEngineService,
    mailService,
  });

  const billingService = createBillingService({
    models: deps.models,
    env: deps.env,
    logger: deps.logger,
    stripeAdapter: deps.stripeAdapter,
  });
  const billingController = createBillingController(billingService);

  apiRouter.use(
    '/auth',
    createAuthRouter({
      controller: authController,
      authenticate,
      authRateLimiter,
    }),
  );

  apiRouter.use(
    '/users',
    createUserRouter({
      controller: userController,
      authenticate,
    }),
  );

  apiRouter.use(
    '/leads',
    createLeadRouter({
      controller: leadController,
      auditController,
      authenticate,
      auditRateLimiter,
    }),
  );

  apiRouter.use(
    '/billing',
    createBillingRouter({
      controller: billingController,
      authenticate,
    }),
  );

  const webhookRouter = createWebhookRouter(billingController);

  return {
    apiRouter,
    webhookRouter,
  };
}

/**
 * Convenience helper preserving existing callers from Phases 3–5 that only mount `/api/v1`.
 */
export function createApiV1Router(deps: ApiV1RouterDependencies): Router {
  return createV1Routers(deps).apiRouter;
}
