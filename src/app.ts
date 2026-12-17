import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response, type Router } from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';
import swaggerUi from 'swagger-ui-express';
import { createCorsOptions } from './config/cors';
import type { AppEnv } from './config/env';
import type { RedisManager } from './config/redis';
import { buildOpenApiSpec } from './config/swagger';
import { createErrorMiddleware, notFoundMiddleware } from './middlewares/error.middleware';
import { createApiRateLimiter } from './middlewares/rateLimit.middleware';
import { requestIdMiddleware } from './middlewares/requestId.middleware';
import { asyncHandler } from './utils/asyncHandler';
import { createHttpLoggerMiddleware, createLogger } from './utils/logger';

export interface CreateAppDependencies {
  readonly env: AppEnv;
  readonly redis: RedisManager;
  readonly logger?: Logger;
  readonly webhookRouter?: Router;
  readonly apiRouter?: Router;
}

export function createApp(deps: CreateAppDependencies): Express {
  const app = express();
  const appLogger = deps.logger ?? createLogger({ level: deps.env.LOG_LEVEL });

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // 1. Correlation ID + structured request logging (with automatic secret redaction)
  app.use(requestIdMiddleware);
  app.use(createHttpLoggerMiddleware(appLogger));

  // 2. Security headers & strict dynamic CORS
  app.use(helmet());
  app.use(cors(createCorsOptions(deps.env.CORS_ORIGINS)));

  // 3. Stripe Webhook raw-body route MUST be mounted BEFORE express.json()
  if (deps.webhookRouter) {
    app.use(
      '/api/v1/webhooks',
      express.raw({ type: 'application/json', limit: '100kb' }),
      deps.webhookRouter,
    );
  }

  // 4. Body parsing with 100kb payload cap & cookies
  app.use(express.json({ limit: '100kb' }));
  app.use(express.urlencoded({ extended: true, limit: '100kb' }));
  app.use(cookieParser());

  // 5. Root API status endpoint
  app.get('/', (req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      data: {
        service: 'LeadScope API',
        status: 'ok',
        version: '1.0.0',
        health: '/health',
        docs: '/api/docs',
      },
      requestId: req.requestId,
    });
  });

  // 6. Health endpoint — reports genuine live Redis diagnostics (never fakes healthy)
  app.get(
    '/health',
    asyncHandler(async (req: Request, res: Response) => {
      const redisHealth = await deps.redis.checkHealth();
      const overallStatus = redisHealth.available ? 'ok' : 'degraded';

      res.status(200).json({
        success: true,
        data: {
          status: overallStatus,
          environment: deps.env.NODE_ENV,
          timestamp: new Date().toISOString(),
          redis: redisHealth,
          integrations: deps.env.integrations,
        },
        requestId: req.requestId,
      });
    }),
  );

  // 6. Interactive OpenAPI 3.0 Documentation (/api/docs & /api/docs.json)
  const vercelUrl = process.env.VERCEL_URL?.trim();
  const openApiServerUrl =
    deps.env.API_PUBLIC_URL ??
    (vercelUrl ? `https://${vercelUrl}` : `http://127.0.0.1:${deps.env.PORT}`);
  const openApiSpec = buildOpenApiSpec({
    serverUrl: openApiServerUrl,
  });

  app.get('/api/docs.json', (_req: Request, res: Response) => {
    res.status(200).json(openApiSpec);
  });

  // Allow Swagger UI's own inline assets strictly on /api/docs while preserving strict Helmet CSP globally
  app.use(
    '/api/docs',
    (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:;",
      );
      next();
    },
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, {
      explorer: true,
      customSiteTitle: 'LeadPulse SaaS — OpenAPI 3.0 Docs',
      swaggerOptions: {
        persistAuthorization: true,
      },
    }),
  );

  // 7. Versioned API mount point with global API rate limiter
  const apiRateLimiter = createApiRateLimiter({
    redis: deps.redis,
    enabled: deps.env.RATE_LIMIT_ENABLED,
    logger: appLogger,
  });
  app.use('/api/v1', apiRateLimiter);

  if (deps.apiRouter) {
    app.use('/api/v1', deps.apiRouter);
  }

  // 8. Terminal 404 & centralized error middleware
  app.use(notFoundMiddleware);
  app.use(
    createErrorMiddleware({
      logger: appLogger,
      isProduction: deps.env.NODE_ENV === 'production',
    }),
  );

  return app;
}

