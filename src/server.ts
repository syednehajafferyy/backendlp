import 'dotenv/config';
import { EnvValidationError } from './config/env';
import { disconnectPrisma } from './config/prisma';
import { initializeRuntime } from './runtime';

async function bootstrap(): Promise<void> {
  let runtime;
  try {
    runtime = await initializeRuntime(process.env);
  } catch (err: unknown) {
    if (err instanceof EnvValidationError) {
      // Fail fast at boot with crisp, non-secret validation diagnostics
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const { app, env, prisma, redis, logger } = runtime;

  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        nodeEnv: env.NODE_ENV,
        redisAvailable: redis.isReady(),
        integrations: env.integrations,
      },
      `LeadPulse API listening on http://127.0.0.1:${env.PORT}`,
    );
  });

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'Graceful shutdown initiated');
    server.close(() => {
      void Promise.all([
        redis.disconnect(),
        disconnectPrisma(prisma, logger),
      ]).finally(() => {
        logger.info('Server, database, and Redis connections closed cleanly');
        process.exit(0);
      });
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void bootstrap();
