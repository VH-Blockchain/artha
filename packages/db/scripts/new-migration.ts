/**
 * pnpm db:migrate:new <name>
 *
 * Replaces `prisma migrate dev`, which needs a shadow database the local `arb` role can't create.
 * 1. apply pending migrations   2. diff the (now up-to-date) database against schema.prisma
 * 3. write prisma/migrations/<UTC timestamp>_<name>/migration.sql   4. apply it and regenerate.
 * Review the SQL before committing. Hand-written CHECK constraints and partial indexes are
 * invisible to the diff, so they are never dropped by it.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const name = process.argv[2];
if (!name || !/^[a-z0-9_]+$/.test(name)) {
  console.error("usage: pnpm db:migrate:new <snake_case_name>");
  process.exit(2);
}
const root = join(import.meta.dirname, "..");
const prisma = (...args: string[]) =>
  execFileSync("pnpm", ["exec", "prisma", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });

prisma("migrate", "deploy");
const sql = prisma("migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script");
if (!sql.replace(/^--.*$/gm, "").trim()) {
  console.log("schema.prisma matches the database: nothing to migrate.");
  process.exit(0);
}
const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const dir = join(root, "prisma", "migrations", `${stamp}_${name}`);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "migration.sql"), sql);
prisma("migrate", "deploy");
prisma("generate");
console.log(`created and applied ${dir}/migration.sql: review it, then commit it with schema.prisma.`);
