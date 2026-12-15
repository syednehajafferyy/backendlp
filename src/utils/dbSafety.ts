export const ALLOWED_LOCAL_DATABASES = new Set<string>(['leadpulse', 'leadpulse_test']);

export interface ParsedDatabaseTarget {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly schema: string;
}

export function parseDatabaseTarget(databaseUrl: string): ParsedDatabaseTarget {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid PostgreSQL URI');
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(`Unsupported database protocol: ${parsed.protocol}`);
  }

  const database = parsed.pathname.replace(/^\/+/, '').trim();
  if (!database) {
    throw new Error('DATABASE_URL must specify an explicit target database name');
  }

  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 5432,
    database,
    schema: parsed.searchParams.get('schema') ?? 'public',
  };
}

/**
 * Safety guard ensuring local migrations, seeds, and tests ONLY ever target
 * the dedicated `leadpulse` or `leadpulse_test` databases (never `postgres` or
 * any unrelated database on the developer's machine).
 */
export function assertAllowedDatabaseTarget(
  databaseUrl: string | undefined,
  allowedDatabases: ReadonlySet<string> = ALLOWED_LOCAL_DATABASES,
): ParsedDatabaseTarget {
  if (!databaseUrl || databaseUrl.trim().length === 0) {
    throw new Error(
      'DATABASE_URL is not set. Create backend/.env from backend/.env.example pointing to `leadpulse` (or backend/.env.test pointing to `leadpulse_test`).',
    );
  }

  const target = parseDatabaseTarget(databaseUrl);

  if (!allowedDatabases.has(target.database)) {
    const allowedList = Array.from(allowedDatabases).join(', ');
    throw new Error(
      `Unsafe database target "${target.database}" on ${target.host}:${target.port}. Allowed databases: ${allowedList}. Refusing to proceed.`,
    );
  }

  return target;
}

