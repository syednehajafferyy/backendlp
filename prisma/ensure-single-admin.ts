import { runEnsureSingleAdminCli } from '../src/bootstrap/ensureSingleAdmin';

export { ensureSingleAdminAccount } from '../src/bootstrap/ensureSingleAdmin';

const argvScript = (process.argv[1] ?? '').replace(/\\/g, '/');
if (argvScript.endsWith('ensure-single-admin.ts') || argvScript.endsWith('ensure-single-admin.js')) {
  runEnsureSingleAdminCli().catch((err: unknown) => {
    console.error('[ensure-single-admin] Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
