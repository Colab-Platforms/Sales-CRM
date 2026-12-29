// Test support for the two-sided CRM: a throwaway database on the LOCAL Docker Postgres that holds both table sets, with AI Adoption connecting as a role that can use only its own.
// Imports nothing that reads the environment, so a test can call startWorkspaceDatabase() before any app module reads the environment.
//   docker run -d --name crm-ai-adoption-test-pg -e POSTGRES_PASSWORD=localtest -e POSTGRES_DB=crm_iso -p 127.0.0.1:5544:5432 postgres:17-alpine
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { generateTablesSql } from "./workspace.setup.js";

export const SERVER = "postgresql://postgres:localtest@127.0.0.1:5544";
const emptyEnv = resolve("sandbox/mock/empty.env");

export interface WorkspaceDatabase {
  /** The owner's connection: sees both table sets. */
  adminUrl: string;
  mainUrl: string;
  aiUrl: string;
  stop(): Promise<void>;
}

/** The tables of the current Prisma schema as SQL. Generating them takes seconds, so the result is kept in the temp folder until the schema changes. */
export function tablesSql(): string {
  const folder = resolve("prisma/schema");
  const hash = createHash("sha256");
  for (const file of readdirSync(folder).sort()) hash.update(readFileSync(join(folder, file)));
  const cached = join(tmpdir(), `crm-tables-${hash.digest("hex").slice(0, 16)}.sql`);
  if (!existsSync(cached)) {
    const partial = `${cached}.${randomUUID()}`; // test files run in parallel: never let one read a half-written file
    writeFileSync(partial, generateTablesSql());
    try {
      renameSync(partial, cached);
    } catch (error) {
      rmSync(partial, { force: true });
      if (!existsSync(cached)) throw error; // Windows refuses to replace a file another test file is reading: that one has the same content
    }
  }
  return readFileSync(cached, "utf8");
}

export async function query<T extends pg.QueryResultRow>(url: string, sql: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const result = await client.query<T>(sql);
    return (Array.isArray(result) ? result.at(-1)! : result).rows;
  } finally {
    await client.end();
  }
}

const MIGRATIONS_TABLE = `CREATE TABLE _prisma_migrations (id VARCHAR(36) PRIMARY KEY, checksum VARCHAR(64) NOT NULL, finished_at TIMESTAMPTZ, migration_name VARCHAR(255) NOT NULL, logs TEXT,
  rolled_back_at TIMESTAMPTZ, started_at TIMESTAMPTZ NOT NULL DEFAULT now(), applied_steps_count INTEGER NOT NULL DEFAULT 0)`;

/** Fills an empty database the way the live one was: every migration in order, with Prisma's own record of them. */
export async function replayMigrations(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(MIGRATIONS_TABLE);
    for (const name of readdirSync("prisma/migrations").filter((entry) => /^\d/.test(entry)).sort()) {
      const sql = readFileSync(`prisma/migrations/${name}/migration.sql`, "utf8");
      // This one adds an enum value and uses it, which Postgres refuses inside one step; run statement by statement it is fine.
      const steps = name === "20261025000000_report_text_and_excel" ? sql.replace(/^\s*--.*$/gm, "").split(/;\s*(?:\n|$)/).filter((step) => step.trim()) : [sql];
      for (const step of steps) await client.query(step);
      await client.query("INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, applied_steps_count) VALUES ($1, $2, now(), $3, 1)", [randomUUID(), createHash("sha256").update(sql).digest("hex"), name]);
    }
  } finally {
    await client.end();
  }
}

/** Creates the database and points this process at it. Call it before importing anything from the app. */
export async function startWorkspaceDatabase(): Promise<WorkspaceDatabase> {
  const suffix = randomUUID().slice(0, 8);
  const name = `crm_ws_${suffix}`;
  const role = `crm_ws_ai_${suffix}`;
  await query(`${SERVER}/postgres`, `CREATE DATABASE ${name}`);
  const adminUrl = `${SERVER}/${name}`;
  const tables = tablesSql();
  await query(
    adminUrl,
    `SET search_path TO public; ${tables}; ${MIGRATIONS_TABLE};
     CREATE SCHEMA ai_adoption; SET search_path TO ai_adoption; ${tables}; ${MIGRATIONS_TABLE};
     CREATE ROLE ${role} LOGIN PASSWORD 'localtest';
     GRANT USAGE ON SCHEMA ai_adoption TO ${role};
     GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ai_adoption TO ${role};
     GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ai_adoption TO ${role};
     ALTER ROLE ${role} SET search_path = ai_adoption;`,
  );
  const aiUrl = `postgresql://${role}:localtest@127.0.0.1:5544/${name}`;
  Object.assign(process.env, {
    DOTENV_PATH: emptyEnv, DOTENV_CONFIG_PATH: emptyEnv, DOTENV_QUIET: "true",
    NODE_ENV: "test", LPL_LOCAL_DB: "true", LOCAL_DB_POOL: "5", DISABLE_BACKGROUND_JOBS: "true",
    DATABASE_URL: adminUrl, DIRECT_URL: "", QUEUE_DATABASE_URL: "",
    JWT_SECRET: "workspace-test-secret-0123456789", INTEGRATION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  });
  return {
    adminUrl,
    mainUrl: adminUrl,
    aiUrl,
    stop: async () => {
      await query(`${SERVER}/postgres`, `DROP DATABASE ${name} WITH (FORCE)`);
      await query(`${SERVER}/postgres`, `DROP ROLE ${role}`);
    },
  };
}
