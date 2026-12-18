import type { JsonObject } from 'swagger-ui-express';
import type { UserRole } from '../types/express';

export interface OpenApiBuildOptions {
  readonly serverUrl?: string;
}

const BEARER_AUTH: ReadonlyArray<Record<string, string[]>> = [{ bearerAuth: [] }];
const REFRESH_COOKIE_AUTH: ReadonlyArray<Record<string, string[]>> = [
  { refreshCookieAuth: [] },
];
const STRIPE_SIG_AUTH: ReadonlyArray<Record<string, string[]>> = [
  { stripeSignatureAuth: [] },
];

const ERROR_REF = { $ref: '#/components/schemas/ErrorResponse' };

function jsonContent(schemaRef: Record<string, unknown>): Record<string, unknown> {
  return {
    'application/json': {
      schema: schemaRef,
    },
  };
}

function errorResponse(description: string): Record<string, unknown> {
  return {
    description,
    content: jsonContent(ERROR_REF),
  };
}

function rolesExt(roles: ReadonlyArray<UserRole>): ReadonlyArray<UserRole> {
  return [...roles];
}

export function buildOpenApiSpec(options: OpenApiBuildOptions = {}): JsonObject {
  const serverUrl = options.serverUrl ?? 'http://127.0.0.1:4000';

  return {
    openapi: '3.0.3',
    info: {
      title: 'LeadPulse SaaS API',
      version: '1.0.0',
      description:
        'B2B Domain Audit, Billing & Automated Outreach Engine. Built in 100% strict TypeScript with JWT Access + HttpOnly Refresh Rotation, strict Single-Admin & Public RBAC (ADMIN, PUBLIC), SSRF/DNS-pinned auditing, 24h Redis caching, branded HTML SMTP outreach, and signature-verified idempotent Stripe Test Mode billing.',
    },
    servers: [
      {
        url: serverUrl,
        description: 'Local LeadPulse API Server',
      },
    ],
    tags: [
      { name: 'System', description: 'Health and infrastructure diagnostics' },
      { name: 'Authentication', description: 'JWT Access + HttpOnly Refresh Token rotation lifecycle' },
      { name: 'Users', description: 'Workspace member listing and ADMIN user provisioning' },
      { name: 'Leads', description: 'Workspace-isolated lead CRUD, pagination, filtering & sorting' },
      { name: 'Audits', description: 'SSRF-hardened SSL/HTTP + PageSpeed v5 audit engine & 24h Redis cache' },
      { name: 'Outreach', description: 'Branded HTML SMTP audit email delivery' },
      { name: 'Billing', description: 'Stripe Test Mode Checkout, workspace credit summary & ADMIN billing console' },
      { name: 'Webhooks', description: 'Raw-body HMAC signature-verified Stripe webhook fulfillment' },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description:
            '15-minute HS256 JWT Access Token obtained from `/api/v1/auth/register`, `/api/v1/auth/login`, or `/api/v1/auth/refresh`.',
        },
        refreshCookieAuth: {
          type: 'apiKey',
          in: 'cookie',
          name: 'lp_refresh_token',
          description:
            '7-day HS256 Refresh Token stored as HttpOnly, SameSite=Strict cookie scoped to `/api/v1/auth` (Secure in production). Rotated atomically on every refresh with token-family reuse revocation.',
        },
        stripeSignatureAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'stripe-signature',
          description:
            'Stripe HMAC-SHA256 signature header verified against the raw `application/json` request buffer via `stripe.webhooks.constructEvent()`.',
        },
      },
      parameters: {
        UuidIdParam: {
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
          description: 'Resource UUID',
        },
        PageQueryParam: {
          name: 'page',
          in: 'query',
          required: false,
          schema: { type: 'integer', minimum: 1, default: 1 },
        },
        LimitQueryParam: {
          name: 'limit',
          in: 'query',
          required: false,
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        },
      },
      schemas: {
        UserRole: {
          type: 'string',
          enum: ['ADMIN', 'PUBLIC'],
        },
        PlanTier: {
          type: 'string',
          enum: ['STARTER', 'PRO', 'ENTERPRISE'],
        },
        LeadStatus: {
          type: 'string',
          enum: ['NEW', 'AUDITED', 'CONTACTED', 'CONVERTED'],
        },
        CreditPackId: {
          type: 'string',
          enum: ['STARTER_50', 'GROWTH_200', 'AGENCY_500'],
        },
        ErrorDetail: {
          type: 'object',
          required: ['message'],
          properties: {
            path: { type: 'string' },
            message: { type: 'string' },
          },
        },
        ErrorResponse: {
          type: 'object',
          required: ['success', 'error', 'requestId'],
          properties: {
            success: { type: 'boolean', enum: [false] },
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', example: 'VALIDATION_ERROR' },
                message: { type: 'string', example: 'Request validation failed' },
                details: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/ErrorDetail' },
                },
              },
            },
            requestId: { type: 'string', example: '9f8c2a1b-3d4e-4f5a-8b6c-7d8e9f0a1b2c' },
          },
        },
        PaginationMeta: {
          type: 'object',
          required: ['total', 'page', 'limit', 'totalPages'],
          properties: {
            total: { type: 'integer', minimum: 0 },
            page: { type: 'integer', minimum: 1 },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
            totalPages: { type: 'integer', minimum: 0 },
          },
        },
        WorkspaceDto: {
          type: 'object',
          required: ['id', 'name', 'slug', 'auditCredits', 'planTier', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string', example: 'LeadPulse Demo Agency' },
            slug: { type: 'string', example: 'leadpulse-demo-agency' },
            auditCredits: { type: 'integer', minimum: 0, example: 25 },
            planTier: { $ref: '#/components/schemas/PlanTier' },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        PublicUserDto: {
          type: 'object',
          required: [
            'id',
            'workspaceId',
            'name',
            'email',
            'role',
            'isActive',
            'createdAt',
            'updatedAt',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            workspaceId: { type: 'string', format: 'uuid' },
            name: { type: 'string', example: 'Amina Tariq' },
            email: { type: 'string', format: 'email', example: 'admin@leadpulse.local' },
            role: { $ref: '#/components/schemas/UserRole' },
            isActive: { type: 'boolean' },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        AuthSessionResponse: {
          type: 'object',
          required: ['success', 'data'],
          properties: {
            success: { type: 'boolean', enum: [true] },
            data: {
              type: 'object',
              required: ['accessToken', 'expiresInSeconds', 'user', 'workspace'],
              properties: {
                accessToken: { type: 'string' },
                expiresInSeconds: { type: 'integer', example: 900 },
                user: { $ref: '#/components/schemas/PublicUserDto' },
                workspace: { $ref: '#/components/schemas/WorkspaceDto' },
              },
            },
          },
        },
        AuditReportSummaryDto: {
          type: 'object',
          required: [
            'id',
            'leadId',
            'performanceScore',
            'seoScore',
            'sslValid',
            'httpStatus',
            'responseTimeMs',
            'fromCache',
            'rawPayload',
            'executedAt',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            leadId: { type: 'string', format: 'uuid' },
            performanceScore: { type: 'integer', minimum: 0, maximum: 100 },
            seoScore: { type: 'integer', minimum: 0, maximum: 100 },
            sslValid: { type: 'boolean' },
            httpStatus: { type: 'integer', nullable: true },
            responseTimeMs: { type: 'integer', minimum: 0 },
            fromCache: { type: 'boolean' },
            rawPayload: { type: 'object', additionalProperties: true },
            executedAt: { type: 'string', format: 'date-time' },
          },
        },
        LeadDto: {
          type: 'object',
          required: [
            'id',
            'workspaceId',
            'companyName',
            'domain',
            'contactEmail',
            'status',
            'score',
            'assignedToId',
            'createdById',
            'assignedTo',
            'latestAudit',
            'createdAt',
            'updatedAt',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            workspaceId: { type: 'string', format: 'uuid' },
            companyName: { type: 'string', example: 'Acme Academy Group' },
            domain: { type: 'string', example: 'acme-school.org' },
            contactEmail: { type: 'string', format: 'email' },
            status: { $ref: '#/components/schemas/LeadStatus' },
            score: { type: 'integer', minimum: 0, maximum: 100 },
            assignedToId: { type: 'string', format: 'uuid', nullable: true },
            createdById: { type: 'string', format: 'uuid' },
            assignedTo: {
              allOf: [{ $ref: '#/components/schemas/PublicUserDto' }],
              nullable: true,
            },
            latestAudit: {
              allOf: [{ $ref: '#/components/schemas/AuditReportSummaryDto' }],
              nullable: true,
            },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        LeadDetailDto: {
          allOf: [
            { $ref: '#/components/schemas/LeadDto' },
            {
              type: 'object',
              required: ['auditReports'],
              properties: {
                auditReports: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/AuditReportSummaryDto' },
                },
              },
            },
          ],
        },
        AuditExecutionResult: {
          type: 'object',
          required: [
            'leadId',
            'domain',
            'opportunityScore',
            'status',
            'fromCache',
            'creditCharged',
            'remainingCredits',
            'durationMs',
            'report',
          ],
          properties: {
            leadId: { type: 'string', format: 'uuid' },
            domain: { type: 'string', example: 'acme-school.org' },
            opportunityScore: { type: 'integer', minimum: 0, maximum: 100 },
            status: { type: 'string', enum: ['AUDITED'] },
            fromCache: { type: 'boolean' },
            creditCharged: { type: 'integer', enum: [0, 1] },
            remainingCredits: { type: 'integer', minimum: 0 },
            durationMs: { type: 'integer', minimum: 0 },
            report: { $ref: '#/components/schemas/AuditReportSummaryDto' },
          },
        },
        CreditPackDefinition: {
          type: 'object',
          required: ['id', 'name', 'description', 'credits', 'amountCents', 'currency', 'planTier'],
          properties: {
            id: { $ref: '#/components/schemas/CreditPackId' },
            name: { type: 'string' },
            description: { type: 'string' },
            credits: { type: 'integer' },
            amountCents: { type: 'integer' },
            currency: { type: 'string', enum: ['usd'] },
            planTier: { $ref: '#/components/schemas/PlanTier' },
          },
        },
        WebhookEventDto: {
          type: 'object',
          required: [
            'id',
            'workspaceId',
            'provider',
            'externalEventId',
            'eventType',
            'amount',
            'currency',
            'creditsAdded',
            'status',
            'processedAt',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            workspaceId: { type: 'string', format: 'uuid', nullable: true },
            provider: { type: 'string', example: 'stripe' },
            externalEventId: { type: 'string', example: 'evt_test_123' },
            eventType: { type: 'string', example: 'checkout.session.completed' },
            amount: { type: 'integer' },
            currency: { type: 'string', example: 'usd' },
            creditsAdded: { type: 'integer' },
            status: { type: 'string', enum: ['PENDING', 'PROCESSED', 'FAILED', 'IGNORED'] },
            processedAt: { type: 'string', format: 'date-time' },
          },
        },
        CreditTransactionDto: {
          type: 'object',
          required: ['id', 'workspaceId', 'userId', 'delta', 'reason', 'referenceId', 'createdAt'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            workspaceId: { type: 'string', format: 'uuid' },
            userId: { type: 'string', format: 'uuid', nullable: true },
            delta: { type: 'integer' },
            reason: {
              type: 'string',
              enum: [
                'STARTER_GRANT',
                'AUDIT_EXECUTION',
                'AUDIT_REFUND',
                'STRIPE_TOPUP',
                'ADMIN_OVERRIDE',
              ],
            },
            referenceId: { type: 'string', nullable: true },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['System'],
          summary: 'Health and infrastructure diagnostics',
          description:
            'Reports honest live Redis PING connectivity (`ok` vs `degraded`) and external integration readiness flags without exposing secrets.',
          responses: {
            '200': {
              description: 'Health check result',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data', 'requestId'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: {
                    type: 'object',
                    required: ['status', 'environment', 'timestamp', 'redis', 'integrations'],
                    properties: {
                      status: { type: 'string', enum: ['ok', 'degraded'] },
                      environment: { type: 'string' },
                      timestamp: { type: 'string', format: 'date-time' },
                      redis: { type: 'object', additionalProperties: true },
                      integrations: { type: 'object', additionalProperties: true },
                    },
                  },
                  requestId: { type: 'string' },
                },
              }),
            },
          },
        },
      },

      '/api/v1/auth/register': {
        post: {
          tags: ['Authentication'],
          summary: 'Register a new workspace and ADMIN user',
          description:
            'Creates a workspace with 10 starter audit credits and an ADMIN user (bcryptjs 12 rounds). Issues a 15m Access JWT and sets the `lp_refresh_token` HttpOnly, SameSite=Strict cookie. Brute-force rate-limited.',
          requestBody: {
            required: true,
            content: jsonContent({
              type: 'object',
              required: ['name', 'email', 'password'],
              additionalProperties: false,
              properties: {
                name: { type: 'string', minLength: 2, maxLength: 120, example: 'Alex Rivera' },
                email: { type: 'string', format: 'email', example: 'alex@agency.example.com' },
                password: {
                  type: 'string',
                  minLength: 8,
                  maxLength: 128,
                  description: 'Must contain uppercase, lowercase, and digit.',
                },
                workspaceName: {
                  type: 'string',
                  minLength: 2,
                  maxLength: 120,
                  example: 'Northstar Digital Agency',
                },
              },
            }),
          },
          responses: {
            '201': {
              description: 'Workspace and ADMIN user created; `lp_refresh_token` Set-Cookie issued',
              content: jsonContent({ $ref: '#/components/schemas/AuthSessionResponse' }),
            },
            '409': errorResponse('Email already registered'),
            '422': errorResponse('Validation error'),
            '429': errorResponse('Rate limit exceeded'),
          },
        },
      },

      '/api/v1/auth/login': {
        post: {
          tags: ['Authentication'],
          summary: 'Authenticate user and issue JWT + Refresh cookie',
          description:
            'Validates credentials against bcryptjs hash, issues 15m Access JWT, and sets 7d HttpOnly SameSite=Strict `lp_refresh_token` cookie. Brute-force rate-limited.',
          requestBody: {
            required: true,
            content: jsonContent({
              type: 'object',
              required: ['email', 'password'],
              additionalProperties: false,
              properties: {
                email: { type: 'string', format: 'email', example: 'admin@leadpulse.local' },
                password: { type: 'string', minLength: 1, maxLength: 128 },
              },
            }),
          },
          responses: {
            '200': {
              description: 'Authenticated session',
              content: jsonContent({ $ref: '#/components/schemas/AuthSessionResponse' }),
            },
            '401': errorResponse('Invalid credentials'),
            '403': errorResponse('Account deactivated'),
            '422': errorResponse('Validation error'),
            '429': errorResponse('Rate limit exceeded'),
          },
        },
      },

      '/api/v1/auth/session': {
        get: {
          tags: ['Authentication'],
          summary: 'Non-mutating HttpOnly refresh session check',
          description:
            'Checks whether a valid, non-expired, non-revoked `lp_refresh_token` cookie exists without rotating tokens or returning 401 console errors.',
          security: REFRESH_COOKIE_AUTH,
          responses: {
            '200': {
              description: 'Boolean session presence indicator',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: {
                    type: 'object',
                    required: ['authenticated'],
                    properties: { authenticated: { type: 'boolean' } },
                  },
                },
              }),
            },
          },
        },
      },

      '/api/v1/auth/refresh': {
        post: {
          tags: ['Authentication'],
          summary: 'Rotate refresh token cookie and mint fresh Access JWT',
          description:
            'Verifies `lp_refresh_token` HttpOnly cookie, atomically rotates the DB hash, and detects token reuse (revoking the entire token family and returning `401 TOKEN_REUSE_DETECTED`).',
          security: REFRESH_COOKIE_AUTH,
          responses: {
            '200': {
              description: 'Rotated Access JWT + refreshed HttpOnly cookie',
              content: jsonContent({ $ref: '#/components/schemas/AuthSessionResponse' }),
            },
            '401': errorResponse('Missing, expired, invalid, or reused refresh token'),
            '429': errorResponse('Rate limit exceeded'),
          },
        },
      },

      '/api/v1/auth/logout': {
        post: {
          tags: ['Authentication'],
          summary: 'Revoke refresh token and clear session cookie',
          description: 'Revokes the current `lp_refresh_token` in PostgreSQL and clears the cookie.',
          security: REFRESH_COOKIE_AUTH,
          responses: {
            '200': {
              description: 'Logged out cleanly',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: {
                    type: 'object',
                    required: ['loggedOut'],
                    properties: { loggedOut: { type: 'boolean', enum: [true] } },
                  },
                },
              }),
            },
          },
        },
      },

      '/api/v1/auth/me': {
        get: {
          tags: ['Authentication'],
          summary: 'Get authenticated user profile and workspace credits',
          description: 'Allowed roles: `ADMIN`, `PUBLIC`. Never exposes `passwordHash`.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN', 'PUBLIC']),
          responses: {
            '200': {
              description: 'Current user and workspace summary',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: {
                    type: 'object',
                    required: ['user', 'workspace'],
                    properties: {
                      user: { $ref: '#/components/schemas/PublicUserDto' },
                      workspace: { $ref: '#/components/schemas/WorkspaceDto' },
                    },
                  },
                },
              }),
            },
            '401': errorResponse('Unauthorized or expired token'),
            '403': errorResponse('Account deactivated'),
          },
        },
      },

      '/api/v1/users': {
        get: {
          tags: ['Users'],
          summary: 'List all active users across the platform',
          description: 'Allowed roles: `ADMIN` only.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          responses: {
            '200': {
              description: 'Active workspace members',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/PublicUserDto' },
                  },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC)'),
          },
        },
        post: {
          tags: ['Users'],
          summary: 'Provision a new team member in the authenticated workspace',
          description: 'Allowed roles: `ADMIN` only.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          requestBody: {
            required: true,
            content: jsonContent({
              type: 'object',
              required: ['name', 'email', 'password', 'role'],
              additionalProperties: false,
              properties: {
                name: { type: 'string', minLength: 2, maxLength: 120 },
                email: { type: 'string', format: 'email' },
                password: { type: 'string', minLength: 8, maxLength: 128 },
                role: { $ref: '#/components/schemas/UserRole' },
              },
            }),
          },
          responses: {
            '201': {
              description: 'Workspace user created',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { $ref: '#/components/schemas/PublicUserDto' },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC or single-admin violation)'),
            '409': errorResponse('Email already exists'),
            '422': errorResponse('Validation error'),
          },
        },
      },

      '/api/v1/users/{id}': {
        get: {
          tags: ['Users'],
          summary: 'Get a single workspace member by ID',
          description: 'Allowed roles: `ADMIN` only. Returns `404` when user does not exist.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          parameters: [{ $ref: '#/components/parameters/UuidIdParam' }],
          responses: {
            '200': {
              description: 'Workspace member details',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { $ref: '#/components/schemas/PublicUserDto' },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC)'),
            '404': errorResponse('User not found in workspace'),
            '422': errorResponse('Invalid UUID'),
          },
        },
        patch: {
          tags: ['Users'],
          summary: 'Update user details (name, email, or password)',
          description:
            'Allowed roles: `ADMIN` only. Role changes and designated admin email modifications are blocked (`403 SINGLE_ADMIN_VIOLATION`).',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          parameters: [{ $ref: '#/components/parameters/UuidIdParam' }],
          requestBody: {
            required: true,
            content: jsonContent({
              type: 'object',
              minProperties: 1,
              additionalProperties: false,
              properties: {
                name: { type: 'string', minLength: 2, maxLength: 120 },
                email: { type: 'string', format: 'email' },
                password: { type: 'string', minLength: 8, maxLength: 128 },
                role: { $ref: '#/components/schemas/UserRole' },
              },
            }),
          },
          responses: {
            '200': {
              description: 'User updated',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { $ref: '#/components/schemas/PublicUserDto' },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC or single-admin policy)'),
            '404': errorResponse('User not found'),
            '409': errorResponse('Email already exists'),
            '422': errorResponse('Validation error'),
          },
        },
        delete: {
          tags: ['Users'],
          summary: 'Delete a PUBLIC user safely (preserving leads & audit reports)',
          description:
            'Allowed roles: `ADMIN` only. Reassigns created leads to the Admin and clears assignments without cascading lead/audit loss. Designated admin deletion is blocked (`403`).',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          parameters: [{ $ref: '#/components/parameters/UuidIdParam' }],
          responses: {
            '204': { description: 'User deleted (No Content)' },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC or designated ADMIN deletion)'),
            '404': errorResponse('User not found'),
            '422': errorResponse('Invalid UUID'),
          },
        },
      },

      '/api/v1/leads': {
        get: {
          tags: ['Leads'],
          summary: 'List leads with pagination, filtering, and sorting',
          description:
            'Allowed roles: `ADMIN` (all leads), `PUBLIC` (assigned leads only).',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN', 'PUBLIC']),
          parameters: [
            { $ref: '#/components/parameters/PageQueryParam' },
            {
              name: 'limit',
              in: 'query',
              required: false,
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
            },
            {
              name: 'status',
              in: 'query',
              required: false,
              schema: { $ref: '#/components/schemas/LeadStatus' },
            },
            {
              name: 'minScore',
              in: 'query',
              required: false,
              schema: { type: 'integer', minimum: 0, maximum: 100 },
            },
            {
              name: 'search',
              in: 'query',
              required: false,
              schema: { type: 'string', maxLength: 120 },
              description: 'Case-insensitive match on companyName, domain, or contactEmail',
            },
            {
              name: 'assignedToId',
              in: 'query',
              required: false,
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'sortBy',
              in: 'query',
              required: false,
              schema: {
                type: 'string',
                enum: ['createdAt', 'updatedAt', 'score', 'companyName', 'status'],
                default: 'createdAt',
              },
            },
            {
              name: 'sortOrder',
              in: 'query',
              required: false,
              schema: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
            },
          ],
          responses: {
            '200': {
              description: 'Paginated lead list',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data', 'meta'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { type: 'array', items: { $ref: '#/components/schemas/LeadDto' } },
                  meta: { $ref: '#/components/schemas/PaginationMeta' },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC filtering by another user)'),
            '422': errorResponse('Invalid query parameters'),
          },
        },
        post: {
          tags: ['Leads'],
          summary: 'Create a new lead in the authenticated workspace',
          description:
            'Allowed roles: `ADMIN` only. Sanitizes text against XSS, normalizes/validates public hostnames, and verifies assignee is an active PUBLIC user.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          requestBody: {
            required: true,
            content: jsonContent({
              type: 'object',
              required: ['companyName', 'domain', 'contactEmail'],
              additionalProperties: false,
              properties: {
                companyName: { type: 'string', minLength: 2, maxLength: 160, example: 'Acme Academy' },
                domain: { type: 'string', example: 'acme-school.org' },
                contactEmail: { type: 'string', format: 'email', example: 'it@acme-school.org' },
                assignedToId: { type: 'string', format: 'uuid', nullable: true },
              },
            }),
          },
          responses: {
            '201': {
              description: 'Lead created',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { $ref: '#/components/schemas/LeadDto' },
                },
              }),
            },
            '400': errorResponse('Invalid assignee outside workspace'),
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC)'),
            '422': errorResponse('Validation error'),
          },
        },
      },

      '/api/v1/leads/bulk-audit': {
        post: {
          tags: ['Audits'],
          summary: 'Execute bounded-concurrency bulk domain audits',
          description:
            'Allowed roles: `ADMIN` only. Accepts 1–10 lead UUIDs (deduplicated), executes up to 3 concurrently with SSRF protection, 24h Redis caching, atomic credits, and isolated per-lead error reporting. Audit rate-limited.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          requestBody: {
            required: true,
            content: jsonContent({
              type: 'object',
              required: ['leadIds'],
              additionalProperties: false,
              properties: {
                leadIds: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 10,
                  items: { type: 'string', format: 'uuid' },
                },
                forceRefresh: { type: 'boolean', default: false },
              },
            }),
          },
          responses: {
            '200': {
              description: 'Bulk audit execution summary with per-lead outcomes',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: {
                    type: 'object',
                    required: ['total', 'succeeded', 'failed', 'results'],
                    properties: {
                      total: { type: 'integer' },
                      succeeded: { type: 'integer' },
                      failed: { type: 'integer' },
                      results: { type: 'array', items: { type: 'object', additionalProperties: true } },
                    },
                  },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC)'),
            '422': errorResponse('Validation error (>10 IDs or invalid UUIDs)'),
            '429': errorResponse('Audit quota rate limit exceeded'),
          },
        },
      },

      '/api/v1/leads/{id}': {
        get: {
          tags: ['Leads'],
          summary: 'Get lead details and recent audit report history',
          description:
            'Allowed roles: `ADMIN` (any lead), `PUBLIC` (assigned lead only; `403` otherwise).',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN', 'PUBLIC']),
          parameters: [{ $ref: '#/components/parameters/UuidIdParam' }],
          responses: {
            '200': {
              description: 'Lead detail with recent audit reports',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { $ref: '#/components/schemas/LeadDetailDto' },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (unassigned PUBLIC user)'),
            '404': errorResponse('Lead not found in workspace'),
            '422': errorResponse('Invalid UUID'),
          },
        },
        patch: {
          tags: ['Leads'],
          summary: 'Update lead properties, status, or assignment',
          description:
            'Allowed roles: `ADMIN` (all fields including assignment), `PUBLIC` (permitted fields on assigned leads only; `assignedToId` and `score` rejected with `403`).',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN', 'PUBLIC']),
          parameters: [{ $ref: '#/components/parameters/UuidIdParam' }],
          requestBody: {
            required: true,
            content: jsonContent({
              type: 'object',
              minProperties: 1,
              additionalProperties: false,
              properties: {
                companyName: { type: 'string', minLength: 2, maxLength: 160 },
                domain: { type: 'string' },
                contactEmail: { type: 'string', format: 'email' },
                status: { $ref: '#/components/schemas/LeadStatus' },
                score: { type: 'integer', minimum: 0, maximum: 100 },
                assignedToId: { type: 'string', format: 'uuid', nullable: true },
              },
            }),
          },
          responses: {
            '200': {
              description: 'Lead updated',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { $ref: '#/components/schemas/LeadDto' },
                },
              }),
            },
            '400': errorResponse('Invalid assignee outside workspace'),
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC)'),
            '404': errorResponse('Lead not found in workspace'),
            '422': errorResponse('Validation error'),
          },
        },
        delete: {
          tags: ['Leads'],
          summary: 'Delete a lead and cascade its audit reports',
          description: 'Allowed roles: `ADMIN` only. Cross-workspace returns `404`.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          parameters: [{ $ref: '#/components/parameters/UuidIdParam' }],
          responses: {
            '204': { description: 'Lead deleted (No Content)' },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC or single-admin violation)'),
            '404': errorResponse('Lead not found in workspace'),
            '422': errorResponse('Invalid UUID'),
          },
        },
      },

      '/api/v1/leads/{id}/assign': {
        patch: {
          tags: ['Leads'],
          summary: 'Assign or reassign a lead to an active PUBLIC user',
          description: 'Allowed roles: `ADMIN` only. Public users receive `403 Forbidden`.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          parameters: [{ $ref: '#/components/parameters/UuidIdParam' }],
          requestBody: {
            required: true,
            content: jsonContent({
              type: 'object',
              required: ['assignedToId'],
              additionalProperties: false,
              properties: {
                assignedToId: { type: 'string', format: 'uuid', nullable: true },
              },
            }),
          },
          responses: {
            '200': {
              description: 'Lead assignment updated',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { $ref: '#/components/schemas/LeadDto' },
                },
              }),
            },
            '400': errorResponse('Invalid or non-public assignee'),
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC)'),
            '404': errorResponse('Lead not found'),
          },
        },
      },

      '/api/v1/leads/{id}/run-audit': {
        post: {
          tags: ['Audits'],
          summary: 'Run SSL/HTTP + PageSpeed v5 domain audit with 24h Redis cache',
          description:
            'Allowed roles: `ADMIN`, `PUBLIC` (assigned lead only). Enforces SSRF & DNS-pinned probes, checks 24h Redis cache `audit:domain:{hostname}` (0 credits on cache hit), deducts 1 credit atomically on live run (auto-refunded on 502), and updates lead to `AUDITED`. `?forceRefresh=true` is restricted to `ADMIN` only (`403` for `PUBLIC`). Audit rate-limited.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN', 'PUBLIC']),
          parameters: [
            { $ref: '#/components/parameters/UuidIdParam' },
            {
              name: 'forceRefresh',
              in: 'query',
              required: false,
              schema: { type: 'boolean', default: false },
              description: 'Bypass 24h Redis cache (`ADMIN` only).',
            },
          ],
          responses: {
            '200': {
              description: 'Audit executed (live or Redis-cached)',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { $ref: '#/components/schemas/AuditExecutionResult' },
                },
              }),
            },
            '400': errorResponse('SSRF blocked or DNS resolution failed'),
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (unassigned PUBLIC user, PUBLIC forceRefresh, or insufficient credits)'),
            '404': errorResponse('Lead not found in workspace'),
            '422': errorResponse('Validation error'),
            '429': errorResponse('Audit quota rate limit exceeded'),
            '502': errorResponse('Upstream PageSpeed API error (credit automatically refunded)'),
          },
        },
      },

      '/api/v1/leads/{id}/send-email': {
        post: {
          tags: ['Outreach'],
          summary: 'Send branded HTML audit outreach email via SMTP',
          description:
            'Allowed roles: `ADMIN`, `PUBLIC` (assigned lead only). Requires an existing `AuditReport` (`400` otherwise), escapes all HTML/header values, delivers via Nodemailer SMTP, and transitions lead status to `CONTACTED` only upon verified delivery.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN', 'PUBLIC']),
          parameters: [{ $ref: '#/components/parameters/UuidIdParam' }],
          requestBody: {
            required: false,
            content: jsonContent({
              type: 'object',
              additionalProperties: false,
              properties: {
                recipientEmail: { type: 'string', format: 'email' },
                customMessage: { type: 'string', maxLength: 500 },
              },
            }),
          },
          responses: {
            '200': {
              description: 'Outreach email delivered and lead status updated to CONTACTED',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: {
                    type: 'object',
                    required: ['lead', 'recipientEmail', 'subject', 'messageId', 'previewUrl'],
                    properties: {
                      lead: { $ref: '#/components/schemas/LeadDto' },
                      recipientEmail: { type: 'string', format: 'email' },
                      subject: { type: 'string' },
                      messageId: { type: 'string' },
                      previewUrl: { type: 'string', nullable: true },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Lead has not been audited yet'),
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (unassigned PUBLIC user)'),
            '404': errorResponse('Lead not found in workspace'),
            '422': errorResponse('Validation error'),
            '502': errorResponse('SMTP delivery failed or SMTP not configured (status unchanged)'),
          },
        },
      },

      '/api/v1/billing/summary': {
        get: {
          tags: ['Billing'],
          summary: 'Get workspace credit balance, plan tier, and credit pack catalog',
          description:
            'Allowed roles: `ADMIN` only (`PUBLIC` receives `403` and reads current credit balance via `GET /api/v1/auth/me`).',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          responses: {
            '200': {
              description: 'Billing summary and server-authoritative credit pack catalog',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: {
                    type: 'object',
                    required: ['workspace', 'stripeConfigured', 'creditPacks'],
                    properties: {
                      workspace: { $ref: '#/components/schemas/WorkspaceDto' },
                      stripeConfigured: { type: 'boolean' },
                      creditPacks: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/CreditPackDefinition' },
                      },
                    },
                  },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC)'),
          },
        },
      },

      '/api/v1/billing/checkout': {
        post: {
          tags: ['Billing'],
          summary: 'Create Stripe Test Mode Checkout session for a credit pack',
          description:
            'Allowed roles: `ADMIN` only. Accepts only server-defined `packId`; prices and credit amounts are resolved strictly server-side. Credits are never granted until signature-verified webhook fulfillment.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          requestBody: {
            required: true,
            content: jsonContent({
              type: 'object',
              required: ['packId'],
              additionalProperties: false,
              properties: {
                packId: { $ref: '#/components/schemas/CreditPackId' },
              },
            }),
          },
          responses: {
            '200': {
              description: 'Stripe Test Mode Checkout session URL',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: {
                    type: 'object',
                    required: ['sessionId', 'checkoutUrl', 'pack'],
                    properties: {
                      sessionId: { type: 'string' },
                      checkoutUrl: { type: 'string', format: 'uri' },
                      pack: { $ref: '#/components/schemas/CreditPackDefinition' },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Non-test Stripe key rejected'),
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC)'),
            '422': errorResponse('Validation error'),
            '502': errorResponse('Stripe not configured or upstream Stripe API error'),
          },
        },
      },

      '/api/v1/billing/checkout/{sessionId}': {
        get: {
          tags: ['Billing'],
          summary: 'Inspect Stripe Checkout session status (ownership-validated)',
          description:
            'Allowed roles: `ADMIN` only. Read-only status check validating `metadata.workspaceId === req.user.workspaceId` (`404` for other workspaces). Never mutates credits.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          parameters: [
            {
              name: 'sessionId',
              in: 'path',
              required: true,
              schema: { type: 'string', minLength: 5, maxLength: 200 },
            },
          ],
          responses: {
            '200': {
              description: 'Checkout session status',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: {
                    type: 'object',
                    required: ['sessionId', 'status', 'paymentStatus', 'amountTotal', 'currency', 'packId', 'note'],
                    properties: {
                      sessionId: { type: 'string' },
                      status: { type: 'string', nullable: true },
                      paymentStatus: { type: 'string' },
                      amountTotal: { type: 'integer', nullable: true },
                      currency: { type: 'string', nullable: true },
                      packId: { type: 'string', nullable: true },
                      note: { type: 'string' },
                    },
                  },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC)'),
            '404': errorResponse('Checkout session not found in workspace'),
          },
        },
      },

      '/api/v1/billing/webhooks': {
        get: {
          tags: ['Billing'],
          summary: 'List paginated Stripe webhook audit logs for workspace',
          description: 'Allowed roles: `ADMIN` only. Strictly workspace-scoped.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          parameters: [
            { $ref: '#/components/parameters/PageQueryParam' },
            { $ref: '#/components/parameters/LimitQueryParam' },
          ],
          responses: {
            '200': {
              description: 'Paginated webhook event audit log',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data', 'meta'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { type: 'array', items: { $ref: '#/components/schemas/WebhookEventDto' } },
                  meta: { $ref: '#/components/schemas/PaginationMeta' },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC or single-admin violation)'),
            '422': errorResponse('Invalid pagination parameters'),
          },
        },
      },

      '/api/v1/billing/transactions': {
        get: {
          tags: ['Billing'],
          summary: 'List paginated workspace credit transaction ledger',
          description: 'Allowed roles: `ADMIN` only. Strictly workspace-scoped.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          parameters: [
            { $ref: '#/components/parameters/PageQueryParam' },
            { $ref: '#/components/parameters/LimitQueryParam' },
          ],
          responses: {
            '200': {
              description: 'Paginated credit transaction history',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data', 'meta'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { type: 'array', items: { $ref: '#/components/schemas/CreditTransactionDto' } },
                  meta: { $ref: '#/components/schemas/PaginationMeta' },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC or single-admin violation)'),
            '422': errorResponse('Invalid pagination parameters'),
          },
        },
      },

      '/api/v1/billing/quota': {
        patch: {
          tags: ['Billing'],
          summary: 'Override workspace audit credit balance and/or plan tier',
          description:
            'Allowed roles: `ADMIN` only. Atomically updates workspace credits and records an `ADMIN_OVERRIDE` ledger entry.',
          security: BEARER_AUTH,
          'x-roles': rolesExt(['ADMIN']),
          requestBody: {
            required: true,
            content: jsonContent({
              type: 'object',
              required: ['auditCredits'],
              additionalProperties: false,
              properties: {
                auditCredits: { type: 'integer', minimum: 0, maximum: 100000 },
                planTier: { $ref: '#/components/schemas/PlanTier' },
                reasonNote: { type: 'string', maxLength: 200 },
              },
            }),
          },
          responses: {
            '200': {
              description: 'Updated workspace quota',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: { $ref: '#/components/schemas/WorkspaceDto' },
                },
              }),
            },
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden (PUBLIC or single-admin violation)'),
            '422': errorResponse('Validation error'),
          },
        },
      },

      '/api/v1/webhooks/stripe': {
        post: {
          tags: ['Webhooks'],
          summary: 'Stripe Test Mode webhook receiver (raw body + HMAC signature)',
          description:
            'Mounted with `express.raw({ type: "application/json", limit: "100kb" })` strictly BEFORE `express.json()`. No JWT required; authenticates exclusively via `stripe-signature` HMAC verification against the raw request buffer. Rejects live-mode events and enforces transactional idempotency using unique `WebhookEvent.externalEventId`.',
          security: STRIPE_SIG_AUTH,
          parameters: [
            {
              name: 'stripe-signature',
              in: 'header',
              required: true,
              schema: { type: 'string' },
              description: 'Stripe HMAC webhook signature header (`t=...,v1=...`)',
            },
          ],
          requestBody: {
            required: true,
            description: 'Raw JSON Stripe Event payload (bytes must remain unmodified for HMAC verification)',
            content: jsonContent({
              type: 'object',
              required: ['id', 'type', 'livemode', 'data'],
              properties: {
                id: { type: 'string', example: 'evt_test_123456' },
                type: { type: 'string', example: 'checkout.session.completed' },
                livemode: { type: 'boolean', enum: [false] },
                data: { type: 'object', additionalProperties: true },
              },
            }),
          },
          responses: {
            '200': {
              description: 'Webhook acknowledged (credited, duplicate ignored, awaiting_payment, failed_recorded, or ignored)',
              content: jsonContent({
                type: 'object',
                required: ['success', 'data'],
                properties: {
                  success: { type: 'boolean', enum: [true] },
                  data: {
                    type: 'object',
                    required: ['received', 'eventId', 'eventType', 'duplicate', 'status', 'creditsAdded'],
                    properties: {
                      received: { type: 'boolean', enum: [true] },
                      eventId: { type: 'string' },
                      eventType: { type: 'string' },
                      duplicate: { type: 'boolean' },
                      status: {
                        type: 'string',
                        enum: ['credited', 'awaiting_payment', 'failed_recorded', 'ignored'],
                      },
                      creditsAdded: { type: 'integer' },
                      newCreditBalance: { type: 'integer' },
                    },
                  },
                },
              }),
            },
            '400': errorResponse('Missing/invalid stripe-signature, non-raw payload, or live-mode event'),
            '502': errorResponse('Stripe webhook secret not configured'),
          },
        },
      },
    },
  };
}

