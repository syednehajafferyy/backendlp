import { execSync } from 'node:child_process';

function runStep(label, command) {
  console.log(`[build] ${label}...`);
  execSync(command, { stdio: 'inherit' });
}

runStep('Generating Prisma client', 'npx prisma generate');
runStep('Compiling TypeScript', 'npx tsc -p tsconfig.json');

// On Vercel production builds, safely deploy idempotent SQL migrations and ensure
// the single designated ADMIN account exists using compiled plain Node.js (no devDependencies needed).
if (Boolean(process.env.VERCEL) && Boolean(process.env.DATABASE_URL)) {
  runStep('Deploying Prisma migrations to production database', 'npx prisma migrate deploy');
  runStep('Ensuring single designated ADMIN account', 'node dist/bootstrap/ensureSingleAdmin.js');
}
