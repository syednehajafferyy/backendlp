import type { IncomingMessage, ServerResponse } from 'node:http';
import { EnvValidationError } from '../src/config/env';
import { getRuntime } from '../src/runtime';

export const config = {
  maxDuration: 30,
};

/**
 * Vercel Serverless Function entry point for the LeadPulse Express API.
 * Preserves raw HTTP streams so Stripe webhook signature verification
 * (`express.raw`) operates on the exact unparsed request buffer, and awaits
 * response completion so the serverless runtime never freezes mid-request.
 */
export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const { app } = await getRuntime();
    await new Promise<void>((resolve, reject) => {
      res.once('finish', resolve);
      res.once('close', resolve);
      res.once('error', reject);
      app(req, res);
    });
  } catch (err: unknown) {
    if (!res.headersSent) {
      const isEnvError = err instanceof EnvValidationError;
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          success: false,
          error: {
            code: isEnvError ? 'SERVER_CONFIGURATION_ERROR' : 'SERVER_INITIALIZATION_ERROR',
            message: isEnvError
              ? 'Server environment configuration is invalid. Check Vercel environment variables.'
              : 'LeadPulse backend failed to initialize.',
          },
        }),
      );
    }
  }
}
