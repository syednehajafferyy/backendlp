import { describe, expect, it } from 'vitest';
import {
  assertAllowedDatabaseTarget,
  parseDatabaseTarget,
} from '../../src/utils/dbSafety';

describe('Database target safety guard (dbSafety)', () => {
  it('allows only dedicated leadpulse and leadpulse_test databases', () => {
    const devTarget = assertAllowedDatabaseTarget(
      'postgresql://postgres:secret@127.0.0.1:5432/leadpulse?schema=public',
    );
    expect(devTarget).toEqual({
      host: '127.0.0.1',
      port: 5432,
      database: 'leadpulse',
      schema: 'public',
    });

    const testTarget = assertAllowedDatabaseTarget(
      'postgresql://postgres:secret@127.0.0.1:5432/leadpulse_test?schema=public',
    );
    expect(testTarget.database).toBe('leadpulse_test');
  });

  it('refuses default postgres, production, or unrelated databases', () => {
    expect(() =>
      assertAllowedDatabaseTarget('postgresql://postgres:secret@127.0.0.1:5432/postgres'),
    ).toThrow(/Unsafe database target "postgres"/);

    expect(() =>
      assertAllowedDatabaseTarget('postgresql://postgres:secret@127.0.0.1:5432/other_app'),
    ).toThrow(/Unsafe database target "other_app"/);
  });

  it('rejects missing, non-postgresql, or database-less URIs', () => {
    expect(() => assertAllowedDatabaseTarget(undefined)).toThrow(/DATABASE_URL is not set/);
    expect(() => assertAllowedDatabaseTarget('')).toThrow(/DATABASE_URL is not set/);
    expect(() => parseDatabaseTarget('mysql://root:pass@127.0.0.1:3306/leadpulse')).toThrow(
      /Unsupported database protocol/,
    );
    expect(() => parseDatabaseTarget('postgresql://postgres:pass@127.0.0.1:5432/')).toThrow(
      /must specify an explicit target database name/,
    );
  });
});

