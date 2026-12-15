export type UserRole = 'ADMIN' | 'MANAGER' | 'AGENT';

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: UserRole;
  workspaceId: string;
}

export interface ValidatedRequestData {
  body?: unknown;
  query?: unknown;
  params?: unknown;
}

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      user?: AuthenticatedUser;
      validated?: ValidatedRequestData;
    }
  }
}

