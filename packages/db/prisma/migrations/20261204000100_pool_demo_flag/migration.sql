-- AlterTable
ALTER TABLE "pools" ADD COLUMN     "isDemo" BOOLEAN NOT NULL DEFAULT false;

-- A demo pool is never validated, so nothing can route real funds through it (ADR-015).
ALTER TABLE "pools" ADD CONSTRAINT "pools_demo_never_validated" CHECK (NOT ("isDemo" AND "isValidated"));
