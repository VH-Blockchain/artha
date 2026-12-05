import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client";

export type Db = PrismaClient;

export interface CreateDbOptions {
  /** Postgres schema (default: the URL's `?schema=`, else public). Tests use a throwaway schema. */
  schema?: string;
  /** Max pool connections (pg default 10). */
  max?: number;
}

/**
 * Prisma 7 talks to Postgres through the `pg` driver adapter (no Rust query engine binary).
 * With a schema, model queries are qualified by the adapter, and raw SQL ($queryRaw: analytics) resolves
 * unqualified table names through search_path, so the connection's search_path is set to the same schema.
 */
export function createDb(databaseUrl: string, opts: CreateDbOptions = {}): Db {
  const url = new URL(databaseUrl);
  const schema = opts.schema ?? url.searchParams.get("schema") ?? undefined;
  url.searchParams.delete("schema"); // a pg connection string doesn't understand `schema`
  const adapter = new PrismaPg(
    {
      connectionString: url.toString(),
      ...(opts.max ? { max: opts.max } : {}),
      ...(schema ? { options: `-c search_path="${schema.replaceAll('"', "")}"` } : {}),
    },
    schema ? { schema } : undefined,
  );
  return new PrismaClient({ adapter });
}
