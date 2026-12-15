import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { CookieOptions } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import type { UserRole } from '../types/express';
import { ApiError } from './ApiError';

export const BCRYPT_SALT_ROUNDS = 12;
export const ACCESS_TOKEN_EXPIRES_IN = '15m' as const;
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_EXPIRES_IN = '7d' as const;
export const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const REFRESH_COOKIE_NAME = 'lp_refresh_token' as const;
export const REFRESH_COOKIE_PATH = '/api/v1/auth' as const;

const userRoleSchema = z.enum(['ADMIN', 'MANAGER', 'AGENT']);

const accessTokenPayloadSchema = z.object({
  sub: z.string().uuid(),
  email: z.string().email(),
  role: userRoleSchema,
  workspaceId: z.string().uuid(),
});

const refreshTokenPayloadSchema = z.object({
  sub: z.string().uuid(),
  familyId: z.string().uuid(),
  jti: z.string().uuid(),
});

export interface AccessTokenPayload {
  readonly sub: string;
  readonly email: string;
  readonly role: UserRole;
  readonly workspaceId: string;
}

export interface RefreshTokenPayload {
  readonly sub: string;
  readonly familyId: string;
  readonly jti: string;
}

export async function hashPassword(plainPassword: string): Promise<string> {
  return bcrypt.hash(plainPassword, BCRYPT_SALT_ROUNDS);
}

export async function verifyPassword(
  plainPassword: string,
  passwordHash: string,
): Promise<boolean> {
  return bcrypt.compare(plainPassword, passwordHash);
}

/**
 * Deterministic SHA-256 hex digest for persisting refresh tokens in PostgreSQL.
 * Raw refresh JWTs are never stored in the database.
 */
export function hashRefreshToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function signAccessToken(
  payload: AccessTokenPayload,
  secret: string,
  expiresIn: jwt.SignOptions['expiresIn'] = ACCESS_TOKEN_EXPIRES_IN,
): string {
  return jwt.sign(
    {
      sub: payload.sub,
      email: payload.email,
      role: payload.role,
      workspaceId: payload.workspaceId,
    },
    secret,
    {
      algorithm: 'HS256',
      expiresIn,
    },
  );
}

export function verifyAccessToken(
  token: string,
  secret: string,
): AccessTokenPayload {
  const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
  const parsed = accessTokenPayloadSchema.safeParse(decoded);
  if (!parsed.success) {
    throw ApiError.unauthorized('Malformed access token payload', 'INVALID_TOKEN');
  }
  return parsed.data;
}

export function signRefreshToken(
  payload: RefreshTokenPayload,
  secret: string,
  expiresIn: jwt.SignOptions['expiresIn'] = REFRESH_TOKEN_EXPIRES_IN,
): string {
  return jwt.sign(
    {
      sub: payload.sub,
      familyId: payload.familyId,
      jti: payload.jti,
    },
    secret,
    {
      algorithm: 'HS256',
      expiresIn,
    },
  );
}

export function verifyRefreshToken(
  token: string,
  secret: string,
): RefreshTokenPayload {
  const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
  const parsed = refreshTokenPayloadSchema.safeParse(decoded);
  if (!parsed.success) {
    throw ApiError.unauthorized('Malformed refresh token payload', 'INVALID_TOKEN');
  }
  return parsed.data;
}

export type RefreshCookieSameSite = 'strict' | 'lax' | 'none';

export function buildRefreshCookieOptions(
  cookieSecure: boolean,
  sameSite: RefreshCookieSameSite = 'strict',
): CookieOptions {
  return {
    httpOnly: true,
    secure: cookieSecure,
    sameSite,
    path: REFRESH_COOKIE_PATH,
    maxAge: REFRESH_TOKEN_TTL_MS,
  };
}

export function buildClearRefreshCookieOptions(
  cookieSecure: boolean,
  sameSite: RefreshCookieSameSite = 'strict',
): CookieOptions {
  return {
    httpOnly: true,
    secure: cookieSecure,
    sameSite,
    path: REFRESH_COOKIE_PATH,
  };
}

export function buildWorkspaceSlug(workspaceName: string): string {
  const base = workspaceName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  const suffix = crypto.randomBytes(4).toString('hex');
  return `${base || 'workspace'}-${suffix}`;
}

