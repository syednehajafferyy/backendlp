import type { CorsOptions } from 'cors';
import { ApiError } from '../utils/ApiError';

export const ALLOWED_CORS_METHODS: ReadonlyArray<string> = [
  'GET',
  'POST',
  'PATCH',
  'DELETE',
  'OPTIONS',
];

export const ALLOWED_CORS_HEADERS: ReadonlyArray<string> = [
  'Content-Type',
  'Authorization',
  'X-Request-Id',
];

export function createCorsOptions(allowedOrigins: ReadonlyArray<string>): CorsOptions {
  const originSet = new Set(allowedOrigins);

  return {
    origin: (
      requestOrigin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ): void => {
      // Allow non-browser requests (e.g. curl, Postman, server-to-server webhooks)
      if (!requestOrigin) {
        callback(null, true);
        return;
      }

      if (originSet.has(requestOrigin)) {
        callback(null, true);
        return;
      }

      callback(
        ApiError.forbidden(
          `CORS policy blocks origin: ${requestOrigin}`,
          'CORS_ORIGIN_DENIED',
        ),
      );
    },
    credentials: true,
    methods: [...ALLOWED_CORS_METHODS],
    allowedHeaders: [...ALLOWED_CORS_HEADERS],
    exposedHeaders: ['X-Request-Id', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'Retry-After'],
    maxAge: 600,
    optionsSuccessStatus: 204,
  };
}

