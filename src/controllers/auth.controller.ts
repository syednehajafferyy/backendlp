import type { Request, Response } from 'express';
import { requireAuthUser } from '../middlewares/auth.middleware';
import { getValidatedBody } from '../middlewares/validate.middleware';
import { loginBodySchema, registerBodySchema } from '../schemas/auth.schema';
import type { AuthService } from '../services/auth.service';
import { ApiError } from '../utils/ApiError';
import {
  REFRESH_COOKIE_NAME,
  buildClearRefreshCookieOptions,
  buildRefreshCookieOptions,
  type RefreshCookieSameSite,
} from '../utils/auth';

function extractRefreshCookie(req: Request): string | undefined {
  const cookies: unknown = req.cookies;
  if (typeof cookies !== 'object' || cookies === null) {
    return undefined;
  }
  for (const [key, value] of Object.entries(cookies)) {
    if (key === REFRESH_COOKIE_NAME && typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

const CLEAR_COOKIE_ERROR_CODES = new Set<string>([
  'TOKEN_REUSE_DETECTED',
  'TOKEN_EXPIRED',
  'INVALID_REFRESH_TOKEN',
  'INVALID_TOKEN',
  'ACCOUNT_INACTIVE',
]);

export function createAuthController(params: {
  readonly authService: AuthService;
  readonly cookieSecure: boolean;
  readonly cookieSameSite?: RefreshCookieSameSite;
}) {
  const { authService, cookieSecure, cookieSameSite = 'strict' } = params;

  return {
    register: async (req: Request, res: Response): Promise<void> => {
      const body = getValidatedBody(req, registerBodySchema);
      const session = await authService.register(body);

      res.cookie(
        REFRESH_COOKIE_NAME,
        session.refreshToken,
        buildRefreshCookieOptions(cookieSecure, cookieSameSite),
      );

      res.status(201).json({
        success: true,
        data: {
          accessToken: session.accessToken,
          expiresInSeconds: session.expiresInSeconds,
          user: session.user,
          workspace: session.workspace,
        },
      });
    },

    login: async (req: Request, res: Response): Promise<void> => {
      const body = getValidatedBody(req, loginBodySchema);
      const session = await authService.login(body);

      res.cookie(
        REFRESH_COOKIE_NAME,
        session.refreshToken,
        buildRefreshCookieOptions(cookieSecure, cookieSameSite),
      );

      res.status(200).json({
        success: true,
        data: {
          accessToken: session.accessToken,
          expiresInSeconds: session.expiresInSeconds,
          user: session.user,
          workspace: session.workspace,
        },
      });
    },

    refresh: async (req: Request, res: Response): Promise<void> => {
      const rawRefreshToken = extractRefreshCookie(req);

      try {
        const session = await authService.refresh(rawRefreshToken);

        res.cookie(
          REFRESH_COOKIE_NAME,
          session.refreshToken,
          buildRefreshCookieOptions(cookieSecure, cookieSameSite),
        );

        res.status(200).json({
          success: true,
          data: {
            accessToken: session.accessToken,
            expiresInSeconds: session.expiresInSeconds,
            user: session.user,
            workspace: session.workspace,
          },
        });
      } catch (err: unknown) {
        if (
          (err instanceof ApiError && CLEAR_COOKIE_ERROR_CODES.has(err.code)) ||
          (err instanceof Error &&
            (err.name === 'TokenExpiredError' || err.name === 'JsonWebTokenError'))
        ) {
          res.clearCookie(
            REFRESH_COOKIE_NAME,
            buildClearRefreshCookieOptions(cookieSecure, cookieSameSite),
          );
        }
        throw err;
      }
    },

    session: async (req: Request, res: Response): Promise<void> => {
      res.setHeader('Cache-Control', 'no-store, private');
      const rawRefreshToken = extractRefreshCookie(req);
      const status = await authService.checkSession(rawRefreshToken);

      if (status.clearStaleCookie) {
        res.clearCookie(
          REFRESH_COOKIE_NAME,
          buildClearRefreshCookieOptions(cookieSecure, cookieSameSite),
        );
      }

      res.status(200).json({
        success: true,
        data: {
          authenticated: status.authenticated,
        },
      });
    },

    logout: async (req: Request, res: Response): Promise<void> => {
      const rawRefreshToken = extractRefreshCookie(req);
      await authService.logout(rawRefreshToken);

      res.clearCookie(
        REFRESH_COOKIE_NAME,
        buildClearRefreshCookieOptions(cookieSecure, cookieSameSite),
      );

      res.status(200).json({
        success: true,
        data: {
          loggedOut: true,
        },
      });
    },

    me: async (req: Request, res: Response): Promise<void> => {
      const authUser = requireAuthUser(req);
      const profile = await authService.getMe(authUser);

      res.status(200).json({
        success: true,
        data: profile,
      });
    },
  };
}

export type AuthController = ReturnType<typeof createAuthController>;
