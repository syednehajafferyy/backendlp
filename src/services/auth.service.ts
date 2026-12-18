import crypto from 'node:crypto';
import type { Logger } from 'pino';
import type { AppEnv } from '../config/env';
import {
  isDesignatedAdminEmail,
  resolveAuthoritativeUserRole,
} from '../config/roles';
import {
  toPublicUserDto,
  toWorkspaceDto,
  type ModelsRegistry,
  type PublicUserDto,
  type WorkspaceDto,
} from '../models';
import type {
  CreateWorkspaceUserBody,
  LoginBody,
  RegisterBody,
  UpdateWorkspaceUserBody,
} from '../schemas/auth.schema';
import type { AuthenticatedUser } from '../types/express';
import { ApiError } from '../utils/ApiError';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_MS,
  buildWorkspaceSlug,
  hashPassword,
  hashRefreshToken,
  signAccessToken,
  signRefreshToken,
  verifyPassword,
  verifyRefreshToken,
} from '../utils/auth';
import { logger as defaultLogger } from '../utils/logger';

const DEFAULT_STARTER_CREDITS = 10;

// Valid 12-round bcrypt hash used only to equalize timing when login email does not exist
const DUMMY_BCRYPT_HASH =
  '$2b$12$C6UzMDM.H6dfI/f/IKxGhu6f1x5f8B/k7d4rF.G5n0yP0c1b4x5fK';

export interface AuthSessionResult {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSeconds: number;
  readonly user: PublicUserDto;
  readonly workspace: WorkspaceDto;
}

export interface AuthMeResult {
  readonly user: PublicUserDto;
  readonly workspace: WorkspaceDto;
}

export interface AuthServiceDependencies {
  readonly models: ModelsRegistry;
  readonly env: AppEnv;
  readonly logger?: Logger;
}

export function createAuthService(deps: AuthServiceDependencies) {
  const { models, env } = deps;
  const log = deps.logger ?? defaultLogger;

  async function issueInitialSession(params: {
    readonly userId: string;
    readonly email: string;
    readonly role: AuthenticatedUser['role'];
    readonly workspaceId: string;
    readonly userDto: PublicUserDto;
    readonly workspaceDto: WorkspaceDto;
  }): Promise<AuthSessionResult> {
    const familyId = crypto.randomUUID();
    const jti = crypto.randomUUID();

    const accessToken = signAccessToken(
      {
        sub: params.userId,
        email: params.email,
        role: params.role,
        workspaceId: params.workspaceId,
      },
      env.JWT_ACCESS_SECRET,
    );

    const refreshToken = signRefreshToken(
      {
        sub: params.userId,
        familyId,
        jti,
      },
      env.JWT_REFRESH_SECRET,
    );

    await models.refreshToken.create({
      tokenHash: hashRefreshToken(refreshToken),
      familyId,
      userId: params.userId,
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    });

    return {
      accessToken,
      refreshToken,
      expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
      user: params.userDto,
      workspace: params.workspaceDto,
    };
  }

  return {
    async register(input: RegisterBody): Promise<AuthSessionResult> {
      if (isDesignatedAdminEmail(input.email)) {
        throw ApiError.conflict(
          'This email address is reserved and cannot be registered',
          'EMAIL_RESERVED',
        );
      }

      const workspaceName = input.workspaceName ?? `${input.name}'s Workspace`;
      const workspaceSlug = buildWorkspaceSlug(workspaceName);
      const passwordHash = await hashPassword(input.password);

      // Every newly registered user receives the PUBLIC role — never ADMIN.
      const { user, workspace } = await models.user.createWorkspaceAndAdmin({
        workspaceName,
        workspaceSlug,
        starterCredits: DEFAULT_STARTER_CREDITS,
        name: input.name,
        email: input.email,
        passwordHash,
        role: 'PUBLIC',
      });

      return issueInitialSession({
        userId: user.id,
        email: user.email,
        role: 'PUBLIC',
        workspaceId: user.workspaceId,
        userDto: toPublicUserDto(user),
        workspaceDto: toWorkspaceDto(workspace),
      });
    },

    async login(input: LoginBody): Promise<AuthSessionResult> {
      const found = await models.user.findByEmailWithWorkspace(input.email);
      if (!found) {
        // Equalize timing to resist email enumeration
        await verifyPassword(input.password, DUMMY_BCRYPT_HASH);
        throw ApiError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
      }

      const passwordMatches = await verifyPassword(input.password, found.user.passwordHash);
      if (!passwordMatches) {
        throw ApiError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
      }

      if (!found.user.isActive) {
        throw ApiError.forbidden('User account is deactivated', 'ACCOUNT_INACTIVE');
      }

      const verifiedRole = resolveAuthoritativeUserRole(found.user.email, found.user.role);

      if (input.portal === 'ADMIN' && verifiedRole !== 'ADMIN') {
        throw ApiError.forbidden(
          'You are not authorized to access the Admin portal.',
          'ADMIN_PORTAL_FORBIDDEN',
        );
      }

      if (input.portal === 'PUBLIC' && verifiedRole === 'ADMIN') {
        throw ApiError.forbidden(
          'Administrator accounts must sign in through the Admin portal.',
          'PUBLIC_PORTAL_FORBIDDEN',
        );
      }

      return issueInitialSession({
        userId: found.user.id,
        email: found.user.email,
        role: verifiedRole,
        workspaceId: found.user.workspaceId,
        userDto: toPublicUserDto(found.user),
        workspaceDto: toWorkspaceDto(found.workspace),
      });
    },

    async refresh(rawRefreshToken: string | undefined): Promise<AuthSessionResult> {
      if (!rawRefreshToken) {
        throw ApiError.unauthorized('Refresh token cookie is missing', 'MISSING_REFRESH_TOKEN');
      }

      const payload = verifyRefreshToken(rawRefreshToken, env.JWT_REFRESH_SECRET);
      const tokenHash = hashRefreshToken(rawRefreshToken);
      const storedToken = await models.refreshToken.findByTokenHash(tokenHash);

      if (!storedToken) {
        throw ApiError.unauthorized('Refresh session is invalid or unrecognized', 'INVALID_REFRESH_TOKEN');
      }

      if (
        storedToken.userId !== payload.sub ||
        storedToken.familyId !== payload.familyId
      ) {
        await models.refreshToken.revokeFamily(storedToken.userId, storedToken.familyId);
        log.warn(
          { userId: storedToken.userId, familyId: storedToken.familyId },
          'Refresh token claim mismatch — token family revoked',
        );
        throw ApiError.unauthorized('Invalid refresh token session', 'INVALID_REFRESH_TOKEN');
      }

      // Reuse detection: a previously rotated/revoked token was presented again
      if (storedToken.revokedAt !== null) {
        await models.refreshToken.revokeFamily(storedToken.userId, storedToken.familyId);
        log.warn(
          { userId: storedToken.userId, familyId: storedToken.familyId },
          'Refresh token reuse detected — entire token family revoked',
        );
        throw ApiError.unauthorized(
          'Refresh token reuse detected. Session has been invalidated.',
          'TOKEN_REUSE_DETECTED',
        );
      }

      if (storedToken.expiresAt.getTime() <= Date.now()) {
        await models.refreshToken.revokeByTokenHash(tokenHash);
        throw ApiError.unauthorized('Refresh token has expired', 'TOKEN_EXPIRED');
      }

      const found = await models.user.findByIdWithWorkspace(storedToken.userId);
      if (!found || !found.user.isActive) {
        await models.refreshToken.revokeFamily(storedToken.userId, storedToken.familyId);
        throw ApiError.unauthorized('User account is no longer active', 'ACCOUNT_INACTIVE');
      }

      const nextRefreshToken = signRefreshToken(
        {
          sub: found.user.id,
          familyId: storedToken.familyId,
          jti: crypto.randomUUID(),
        },
        env.JWT_REFRESH_SECRET,
      );

      const rotation = await models.refreshToken.rotateAtomically({
        existingTokenId: storedToken.id,
        userId: found.user.id,
        familyId: storedToken.familyId,
        nextTokenHash: hashRefreshToken(nextRefreshToken),
        nextExpiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
      });

      if (!rotation.rotated) {
        log.warn(
          { userId: found.user.id, familyId: storedToken.familyId },
          'Concurrent refresh token reuse detected during atomic rotation — token family revoked',
        );
        throw ApiError.unauthorized(
          'Refresh token reuse detected. Session has been invalidated.',
          'TOKEN_REUSE_DETECTED',
        );
      }

      const verifiedRole = resolveAuthoritativeUserRole(found.user.email, found.user.role);

      const accessToken = signAccessToken(
        {
          sub: found.user.id,
          email: found.user.email,
          role: verifiedRole,
          workspaceId: found.user.workspaceId,
        },
        env.JWT_ACCESS_SECRET,
      );

      return {
        accessToken,
        refreshToken: nextRefreshToken,
        expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
        user: toPublicUserDto(found.user),
        workspace: toWorkspaceDto(found.workspace),
      };
    },

    async checkSession(
      rawRefreshToken: string | undefined,
    ): Promise<{ readonly authenticated: boolean; readonly clearStaleCookie: boolean }> {
      if (!rawRefreshToken) {
        return { authenticated: false, clearStaleCookie: false };
      }

      let payload: ReturnType<typeof verifyRefreshToken>;
      try {
        payload = verifyRefreshToken(rawRefreshToken, env.JWT_REFRESH_SECRET);
      } catch {
        return { authenticated: false, clearStaleCookie: true };
      }

      const tokenHash = hashRefreshToken(rawRefreshToken);
      const storedToken = await models.refreshToken.findByTokenHash(tokenHash);
      if (
        !storedToken ||
        storedToken.userId !== payload.sub ||
        storedToken.familyId !== payload.familyId ||
        storedToken.revokedAt !== null ||
        storedToken.expiresAt.getTime() <= Date.now()
      ) {
        return { authenticated: false, clearStaleCookie: true };
      }

      const found = await models.user.findByIdWithWorkspace(storedToken.userId);
      if (!found || !found.user.isActive) {
        return { authenticated: false, clearStaleCookie: true };
      }

      return { authenticated: true, clearStaleCookie: false };
    },

    async logout(rawRefreshToken: string | undefined): Promise<void> {
      if (!rawRefreshToken) {
        return;
      }
      const tokenHash = hashRefreshToken(rawRefreshToken);
      await models.refreshToken.revokeByTokenHash(tokenHash);
    },

    async getMe(authUser: AuthenticatedUser): Promise<AuthMeResult> {
      const found = await models.user.findByIdWithWorkspace(authUser.id);
      if (!found || found.user.workspaceId !== authUser.workspaceId) {
        throw ApiError.unauthorized('Authenticated session is no longer valid', 'UNAUTHORIZED');
      }
      if (!found.user.isActive) {
        throw ApiError.forbidden('User account is deactivated', 'ACCOUNT_INACTIVE');
      }

      return {
        user: toPublicUserDto(found.user),
        workspace: toWorkspaceDto(found.workspace),
      };
    },

    async listWorkspaceUsers(_workspaceId: string): Promise<PublicUserDto[]> {
      // The single global ADMIN views all active accounts across the platform so leads can be
      // assigned to any registered PUBLIC user regardless of workspace creation history.
      const users = await models.user.listAllActive();
      return users.map(toPublicUserDto);
    },

    async getWorkspaceUserById(
      userId: string,
      _workspaceId: string,
    ): Promise<PublicUserDto> {
      const user = await models.user.findActiveById(userId);
      if (!user) {
        throw ApiError.notFound('User not found', 'USER_NOT_FOUND');
      }
      return toPublicUserDto(user);
    },

    async createWorkspaceUser(
      workspaceId: string,
      input: CreateWorkspaceUserBody,
    ): Promise<PublicUserDto> {
      if (input.role && input.role !== 'PUBLIC') {
        throw ApiError.forbidden(
          'Only one administrator account is permitted in LeadPulse.',
          'SINGLE_ADMIN_VIOLATION',
        );
      }

      if (isDesignatedAdminEmail(input.email)) {
        throw ApiError.conflict(
          'The designated administrator account already exists and cannot be duplicated.',
          'EMAIL_RESERVED',
        );
      }

      const passwordHash = await hashPassword(input.password);
      const created = await models.user.createInWorkspace({
        workspaceId,
        name: input.name,
        email: input.email,
        passwordHash,
        role: 'PUBLIC',
      });
      return toPublicUserDto(created);
    },

    async updateUserByAdmin(
      targetUserId: string,
      input: UpdateWorkspaceUserBody,
    ): Promise<PublicUserDto> {
      const target = await models.user.findActiveById(targetUserId);
      if (!target) {
        throw ApiError.notFound('User not found', 'USER_NOT_FOUND');
      }

      const targetRole = resolveAuthoritativeUserRole(target.email, target.role);
      if (input.role !== undefined && input.role !== targetRole) {
        throw ApiError.forbidden(
          'Only one administrator account is permitted in LeadPulse.',
          'SINGLE_ADMIN_VIOLATION',
        );
      }

      if (isDesignatedAdminEmail(target.email)) {
        if (input.email !== undefined && !isDesignatedAdminEmail(input.email)) {
          throw ApiError.forbidden(
            'Cannot change the designated administrator email address.',
            'SINGLE_ADMIN_VIOLATION',
          );
        }
      } else if (input.email !== undefined && input.email !== target.email.toLowerCase()) {
        if (isDesignatedAdminEmail(input.email)) {
          throw ApiError.conflict(
            'The designated administrator account already exists and cannot be duplicated.',
            'EMAIL_RESERVED',
          );
        }
        const existingWithEmail = await models.user.findByEmailWithWorkspace(input.email);
        if (existingWithEmail && existingWithEmail.user.id !== target.id) {
          throw ApiError.conflict(
            'An account with this email address already exists.',
            'EMAIL_EXISTS',
          );
        }
      }

      const passwordHash =
        input.password !== undefined ? await hashPassword(input.password) : undefined;

      const updated = await models.user.updateById(target.id, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.email !== undefined && !isDesignatedAdminEmail(target.email)
          ? { email: input.email }
          : {}),
        ...(passwordHash !== undefined ? { passwordHash } : {}),
      });

      return toPublicUserDto(updated);
    },

    async deleteUserByAdmin(adminUserId: string, targetUserId: string): Promise<void> {
      const target = await models.user.findActiveById(targetUserId);
      if (!target) {
        throw ApiError.notFound('User not found', 'USER_NOT_FOUND');
      }

      const targetRole = resolveAuthoritativeUserRole(target.email, target.role);
      if (
        target.id === adminUserId ||
        targetRole === 'ADMIN' ||
        isDesignatedAdminEmail(target.email)
      ) {
        throw ApiError.forbidden(
          'The designated administrator account cannot be deleted.',
          'SINGLE_ADMIN_VIOLATION',
        );
      }

      await models.user.deletePublicUserSafely({
        userId: target.id,
        fallbackCreatorId: adminUserId,
      });
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;

