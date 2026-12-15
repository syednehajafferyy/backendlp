import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const SAFE_REQUEST_ID_REGEX = /^[A-Za-z0-9._-]{8,128}$/;

export function requestIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const incomingHeader = req.header('x-request-id')?.trim();
  const requestId =
    incomingHeader && SAFE_REQUEST_ID_REGEX.test(incomingHeader)
      ? incomingHeader
      : crypto.randomUUID();

  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
}

