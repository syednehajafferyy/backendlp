# LeadPulse Backend (`backendlp`)

Strict TypeScript Express + Prisma (PostgreSQL) + Redis + Gemini AI Website Audit + Stripe Billing + Nodemailer SMTP API for LeadPulse SaaS.

## Local Development (No Docker)

1. Copy `.env.example` to `.env` and fill in your local PostgreSQL, Redis, Gemini, Stripe Test Mode, and SMTP settings.
2. Install dependencies (automatically runs `prisma generate`):
   ```bash
   npm install
   ```
3. Apply local migrations and seed demo accounts:
   ```bash
   npm run db:migrate
   npm run db:seed
   ```
4. Start the local dev server:
   ```bash
   npm run dev
   ```
   - API: `http://127.0.0.1:4000`
   - Health: `http://127.0.0.1:4000/health`
   - Swagger UI: `http://127.0.0.1:4000/api/docs`

## Scripts

- `npm run dev` — Local Express dev server (`src/server.ts`)
- `npm run typecheck` — Strict TypeScript check (`src/` + `api/index.ts`)
- `npm run build` — Generates Prisma Client and compiles `src/` to `dist/`
- `npm test` — Runs Vitest unit & integration test suites
- `npm run db:migrate` — Local safety-guarded Prisma migrations
- `npm run db:migrate:prod` — Production `prisma migrate deploy` for managed cloud Postgres
- `npm run db:seed` — Idempotent demo workspace & lead seed

## Vercel Deployment (Serverless Functions)

- **Entry Point:** `api/index.ts` (rewritten via `vercel.json` from `/(.*)` with `maxDuration: 30`)
- **Framework Preset:** Other
- **Root Directory:** `./`
- **Install Command:** `npm install` (runs `postinstall: prisma generate`)
- **Build Command:** `npm run build`
- **Output Directory:** *(leave blank — Vercel serves `api/index.ts`)*

### Required Production Environment Variables (Vercel)

- `NODE_ENV` (`production`)
- `DATABASE_URL` (Managed PostgreSQL pooled URI, e.g., Neon / Supabase / Prisma Postgres)
- `REDIS_URL` (Managed cloud TLS Redis URI `rediss://...`, e.g., Upstash Redis)
- `JWT_ACCESS_SECRET` (32+ random chars)
- `JWT_REFRESH_SECRET` (32+ distinct random chars)
- `CORS_ORIGINS` (Exact deployed frontend origin, e.g., `https://<your-frontend>.vercel.app`)
- `FRONTEND_URL` (Exact deployed frontend URL, used for Stripe return links)
- `API_PUBLIC_URL` (Exact deployed backend URL, used for Swagger UI server URL)
- `COOKIE_SECURE` (`true`)
- `COOKIE_SAME_SITE` (`none` — required for HttpOnly refresh cookies across separate `*.vercel.app` origins)
- `RATE_LIMIT_ENABLED` (`true`)
- `GEMINI_API_KEY` (Google Gemini API key)
- `GEMINI_MODEL` (`gemini-flash-lite-latest`, optional)
- `STRIPE_SECRET_KEY` (Stripe Test Mode `sk_test_...`)
- `STRIPE_WEBHOOK_SECRET` (Stripe webhook signing secret `whsec_...` for `https://<your-backend>.vercel.app/api/v1/webhooks/stripe`)
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
- `PAGESPEED_API_KEY` *(optional — retained for backwards compatibility; no longer required by the primary Gemini audit engine)*
