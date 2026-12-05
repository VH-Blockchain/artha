import { join } from "node:path";
import { config as loadDotenv } from "dotenv";
import { defineConfig } from "prisma/config";

// One .env at the repo root serves every app (docs/setup/environment.md §1). Real env vars win.
loadDotenv({ path: join(import.meta.dirname, "../../.env"), quiet: true });

const url = process.env.DATABASE_URL;

// No shadow database: the local `arb` role can't CREATE DATABASE, so new migrations are generated
// with `prisma migrate diff` (scripts/new-migration.ts) instead of `migrate dev`. See packages/db/README.md.
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  // `prisma generate` / `validate` need no database; migrate commands fail clearly without DATABASE_URL.
  ...(url ? { datasource: { url } } : {}),
});
