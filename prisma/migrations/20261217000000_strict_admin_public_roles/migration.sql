-- Safe, idempotent migration to strict two-role system (ADMIN / PUBLIC)
-- Preserves all existing users, leads, lead assignments, audit reports, workspaces, and passwords.
-- Enforces the single designated admin restriction at the PostgreSQL database level.

DO $$
DECLARE
  has_legacy_values BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_enum e
    JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'UserRole'
      AND e.enumlabel IN ('MANAGER', 'AGENT')
  ) INTO has_legacy_values;

  IF has_legacy_values THEN
    CREATE TYPE "UserRole_new" AS ENUM ('ADMIN', 'PUBLIC');

    ALTER TABLE "User" ALTER COLUMN "role" DROP DEFAULT;

    ALTER TABLE "User"
      ALTER COLUMN "role" TYPE "UserRole_new"
      USING (
        CASE
          WHEN LOWER("email") = 'syednehajaffery.tms@gmail.com' THEN 'ADMIN'::"UserRole_new"
          ELSE 'PUBLIC'::"UserRole_new"
        END
      );

    DROP TYPE "UserRole";
    ALTER TYPE "UserRole_new" RENAME TO "UserRole";

    ALTER TABLE "User" ALTER COLUMN "role" SET DEFAULT 'PUBLIC'::"UserRole";
  ELSE
    -- Ensure safe idempotent re-runs still enforce role alignment without deleting any rows
    UPDATE "User"
      SET "role" = 'PUBLIC'::"UserRole"
      WHERE "role" = 'ADMIN'::"UserRole"
        AND LOWER("email") <> 'syednehajaffery.tms@gmail.com';

    UPDATE "User"
      SET "role" = 'ADMIN'::"UserRole"
      WHERE LOWER("email") = 'syednehajaffery.tms@gmail.com'
        AND "role" <> 'ADMIN'::"UserRole";

    ALTER TABLE "User" ALTER COLUMN "role" SET DEFAULT 'PUBLIC'::"UserRole";
  END IF;
END $$;

-- Database-level single-admin enforcement: at most ONE row in "User" may hold role = 'ADMIN'
CREATE UNIQUE INDEX IF NOT EXISTS "User_single_admin_role_idx"
  ON "User" ("role")
  WHERE ("role" = 'ADMIN'::"UserRole");

-- Database-level designated-admin email check: only the designated email may hold role = 'ADMIN'
ALTER TABLE "User"
  DROP CONSTRAINT IF EXISTS "User_only_designated_admin_chk";

ALTER TABLE "User"
  ADD CONSTRAINT "User_only_designated_admin_chk"
  CHECK ("role" <> 'ADMIN'::"UserRole" OR LOWER("email") = 'syednehajaffery.tms@gmail.com');
