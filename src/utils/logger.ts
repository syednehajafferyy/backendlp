import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import pinoHttp, { type HttpLogger } from 'pino-http';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const REDACT_PATHS: ReadonlyArray<string> = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'authorization',
  'cookie',
  'password',
  'passwordHash',
  'accessToken',
  'refreshToken',
  'token',
  'stripeSecretKey',
  'stripeWebhookSecret',
  'smtpPass',
  'pageSpeedApiKey',
  'geminiApiKey',
  'cloudflareApiToken',
  'browserWsEndpoint',
  'headers["x-goog-api-key"]',
  'req.headers["x-goog-api-key"]',
  '*.password',
  '*.passwordHash',
  '*.accessToken',
  '*.refreshToken',
  '*.token',
  '*.authorization',
  '*.cookie',
  '*.stripeSecretKey',
  '*.stripeWebhookSecret',
  '*.smtpPass',
  '*.pageSpeedApiKey',
  '*.geminiApiKey',
  '*.cloudflareApiToken',
  '*.browserWsEndpoint',
];

export interface CreateLoggerConfig {
  readonly level?: string;
  readonly destination?: DestinationStream;
}

export function createLogger(config: CreateLoggerConfig = {}): Logger {
  const level = config.level ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info');

  const options: LoggerOptions = {
    level,
    base: { service: 'leadpulse-api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [...REDACT_PATHS],
      censor: '[REDACTED]',
    },
  };

  if (config.destination) {
    return pino(options, config.destination);
  }

  return pino(options);
}

export const logger: Logger = createLogger();

function extractRequestId(req: IncomingMessage): string {
  if ('requestId' in req && typeof req.requestId === 'string' && req.requestId.length > 0) {
    return req.requestId;
  }
  const header = req.headers['x-request-id'];
  if (typeof header === 'string' && header.length > 0) {
    return header;
  }
  return 'unknown';
}

interface SerializedResponseLike {
  readonly statusCode?: number;
  readonly headers?: Readonly<Record<string, unknown>>;
  readonly getHeader?: (name: string) => unknown;
}

function readResponseHeader(res: SerializedResponseLike, name: string): unknown {
  if (typeof res.getHeader === 'function') {
    return res.getHeader(name);
  }
  if (res.headers && typeof res.headers === 'object') {
    return res.headers[name];
  }
  return undefined;
}

export function createHttpLoggerMiddleware(baseLogger: Logger = logger): HttpLogger {
  return pinoHttp({
    logger: baseLogger,
    genReqId: (req: IncomingMessage): string => extractRequestId(req),
    customProps: (req: IncomingMessage): Record<string, string> => ({
      requestId: extractRequestId(req),
    }),
    customLogLevel: (
      _req: IncomingMessage,
      res: ServerResponse,
      err?: Error,
    ): pino.LevelWithSilent => {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    serializers: {
      req: (req: IncomingMessage) => ({
        method: req.method,
        url: req.url,
        headers: {
          host: req.headers.host,
          'user-agent': req.headers['user-agent'],
          authorization: req.headers.authorization,
          cookie: req.headers.cookie,
          'x-request-id': req.headers['x-request-id'],
        },
      }),
      res: (res: SerializedResponseLike) => ({
        statusCode: res.statusCode,
        headers: {
          'content-type': readResponseHeader(res, 'content-type'),
          'set-cookie': readResponseHeader(res, 'set-cookie'),
          'x-request-id': readResponseHeader(res, 'x-request-id'),
        },
      }),
    },
  });
}
