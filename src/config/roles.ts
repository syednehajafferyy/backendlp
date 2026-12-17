import type { UserRole } from '../types/express';

export const DESIGNATED_ADMIN_EMAIL = 'syednehajaffery.tms@gmail.com' as const;
export const DESIGNATED_ADMIN_DISPLAY_NAME = 'LeadScope Administrator' as const;

/**
 * 12-round bcryptjs hash for the designated single-admin account.
 * Plaintext passwords are never stored in source code or the database.
 */
export const DEFAULT_DESIGNATED_ADMIN_PASSWORD_HASH =
  '$2b$12$wVMHNw1i1yNAjrmVSRqdeu3nOm0ptW4n0u3Vw1KlmOZ6VBTBhvudq' as const;

export function getDesignatedAdminPasswordHash(): string {
  const fromEnv = process.env.DESIGNATED_ADMIN_PASSWORD_HASH?.trim();
  if (fromEnv && /^\$2[aby]\$\d{2}\$/.test(fromEnv)) {
    return fromEnv;
  }
  return DEFAULT_DESIGNATED_ADMIN_PASSWORD_HASH;
}

export function normalizeUserEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isDesignatedAdminEmail(email: string): boolean {
  return normalizeUserEmail(email) === DESIGNATED_ADMIN_EMAIL;
}

/**
 * Enforces the single-admin invariant at the application layer:
 * only the designated admin email with database role ADMIN can hold ADMIN privileges.
 * Every other account is unconditionally treated as PUBLIC.
 */
export function resolveAuthoritativeUserRole(
  email: string,
  dbRole: UserRole | string,
): UserRole {
  return dbRole === 'ADMIN' && isDesignatedAdminEmail(email) ? 'ADMIN' : 'PUBLIC';
}
