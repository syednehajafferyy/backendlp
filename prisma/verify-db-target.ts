import 'dotenv/config';
import { assertAllowedDatabaseTarget } from '../src/utils/dbSafety';

const target = assertAllowedDatabaseTarget(process.env.DATABASE_URL);
console.log(
  `[db:verify-target] Verified allowed PostgreSQL target: ${target.host}:${target.port}/${target.database} (schema=${target.schema})`,
);

