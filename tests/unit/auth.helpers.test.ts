import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  BCRYPT_SALT_ROUNDS,
  REFRESH_COOKIE_PATH,
  REFRESH_TOKEN_TTL_MS,
  buildClearRefreshCookieOptions,
  buildRefreshCookieOptions,
  hashPassword,
  hashRefreshToken,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyPassword,
  verifyRefreshToken,
} from '../../src/utils/auth';

const TEST_ACCESS_SECRET = 'unit_access_secret_minimum_32_characters_long_01';
const TEST_REFRESH_SECRET = 'unit_refresh_secret_minimum_32_characters_long_02';

describe('Auth cryptographic, JWT, and cookie helpers', () => {
  it('hashes and verifies passwords using bcryptjs with 12 salt rounds', async () => {
    const plain = 'StrongPass123!';
    const hashed = await hashPassword(plain);

    expect(BCRYPT_SALT_ROUNDS).toBe(12);
    expect(hashed).not.toBe(plain);
    expect(hashed).toMatch(/^\$2[aby]\$12\$/);
    expect(await verifyPassword(plain, hashed)).toBe(true);
    expect(await verifyPassword('WrongPass123!', hashed)).toBe(false);
  });

  it('produces deterministic 64-char SHA-256 hex digest for refresh tokens', () => {
    const token = 'sample.jwt.refresh.token';
    const digestA = hashRefreshToken(token);
    const digestB = hashRefreshToken(token);

    expect(digestA).toBe(digestB);
    expect(digestA).toMatch(/^[a-f0-9]{64}$/);
    expect(digestA).not.toBe(token);
  });

  it('signs and verifies 15-minute access JWTs with strict claims', () => {
    const payload = {
      sub: crypto.randomUUID(),
      email: 'admin@leadpulse.local',
      role: 'ADMIN' as const,
      workspaceId: crypto.randomUUID(),
    };

    const token = signAccessToken(payload, TEST_ACCESS_SECRET);
    const verified = verifyAccessToken(token, TEST_ACCESS_SECRET);
    expect(verified).toEqual(payload);

    const decoded = jwt.decode(token);
    expect(decoded && typeof decoded === 'object' && 'exp' in decoded && 'iat' in decoded).toBe(
      true,
    );
    if (decoded && typeof decoded === 'object' && typeof decoded.exp === 'number' && typeof decoded.iat === 'number') {
      expect(decoded.exp - decoded.iat).toBe(ACCESS_TOKEN_TTL_SECONDS);
    }

    expect(() => verifyAccessToken(token, TEST_REFRESH_SECRET)).toThrow();
  });

  it('rejects expired access and refresh JWTs with TokenExpiredError', () => {
    const expiredAccess = signAccessToken(
      {
        sub: crypto.randomUUID(),
        email: 'expired@leadpulse.local',
        role: 'PUBLIC',
        workspaceId: crypto.randomUUID(),
      },
      TEST_ACCESS_SECRET,
      -10,
    );

    expect(() => verifyAccessToken(expiredAccess, TEST_ACCESS_SECRET)).toThrow(/expired/i);

    const expiredRefresh = signRefreshToken(
      {
        sub: crypto.randomUUID(),
        familyId: crypto.randomUUID(),
        jti: crypto.randomUUID(),
      },
      TEST_REFRESH_SECRET,
      -10,
    );

    expect(() => verifyRefreshToken(expiredRefresh, TEST_REFRESH_SECRET)).toThrow(/expired/i);
  });

  it('signs and verifies 7-day refresh JWTs with sub, familyId, and jti', () => {
    const payload = {
      sub: crypto.randomUUID(),
      familyId: crypto.randomUUID(),
      jti: crypto.randomUUID(),
    };

    const token = signRefreshToken(payload, TEST_REFRESH_SECRET);
    const verified = verifyRefreshToken(token, TEST_REFRESH_SECRET);
    expect(verified).toEqual(payload);

    const decoded = jwt.decode(token);
    if (decoded && typeof decoded === 'object' && typeof decoded.exp === 'number' && typeof decoded.iat === 'number') {
      expect(decoded.exp - decoded.iat).toBe(REFRESH_TOKEN_TTL_MS / 1000);
    }
  });

  it('configures refresh cookies with HttpOnly, SameSite=Strict, and environment-aware Secure flag', () => {
    const prodCookie = buildRefreshCookieOptions(true);
    expect(prodCookie).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      path: REFRESH_COOKIE_PATH,
      maxAge: REFRESH_TOKEN_TTL_MS,
    });

    const devCookie = buildRefreshCookieOptions(false);
    expect(devCookie.httpOnly).toBe(true);
    expect(devCookie.sameSite).toBe('strict');
    expect(devCookie.secure).toBe(false);

    const clearOpts = buildClearRefreshCookieOptions(true);
    expect(clearOpts).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      path: REFRESH_COOKIE_PATH,
    });
  });
});

