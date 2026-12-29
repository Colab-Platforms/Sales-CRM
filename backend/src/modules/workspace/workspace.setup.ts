// The one-time setup of AI Adoption's own tables, database login and user (command: src/scripts/ai-adoption-setup.ts). Everything happens in ONE transaction, so a failure leaves the database exactly as
// it was, and nothing here changes a main CRM table: the main side is only read. The running server never uses this file.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import pg from "pg";
import { resolveMigrationUrl } from "../../lib/migrationUrl.js";
import { hashPassword } from "../../lib/password.js";

export const AI_ADOPTION_ROLE = "ai_adoption_app";
export const AI_ADOPTION_USERNAME = "ai_adaption"; // sign-in ignores upper / lower case

/** The tables of the current Prisma schema, as SQL without a schema name. */
export function generateTablesSql(): string {
  const args = ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-empty", "--to-schema", "prisma/schema", "--script"];
  return execFileSync(process.execPath, args, { encoding: "utf8", maxBuffer: 16_000_000, stdio: ["ignore", "pipe", "ignore"] }).replace(/CREATE SCHEMA[^;]*;/g, "");
}

/** What the migrations add that the Prisma schema does not describe, taken from the migrations themselves: one index, one trigger, and the fixed rows the shared code expects. */
export function generateSeedSql(): string {
  const parts: [migration: string, statement: RegExp][] = [
    ["20261105000000_coupons", /CREATE UNIQUE INDEX IF NOT EXISTS "coupons_code_live_key"[^;]*;/],
    ["20261119000000_report_snapshots", /CREATE OR REPLACE FUNCTION report_snapshots_immutable\(\)[\s\S]*?LANGUAGE plpgsql;/],
    ["20261119000000_report_snapshots", /CREATE TRIGGER report_snapshots_no_update [^;]*;/],
    ["20260925030000_seed_call_outcomes", /INSERT INTO "call_outcomes" [\s\S]*?ON CONFLICT \(code\) DO NOTHING;/],
    ["20261124000000_lead_segments_import_v2", /INSERT INTO "segments" [\s\S]*?;/],
  ];
  return parts
    .map(([migration, statement]) => {
      const found = statement.exec(readFileSync(`prisma/migrations/${migration}/migration.sql`, "utf8"));
      if (!found) throw new Error(`Migration ${migration} no longer contains what the setup needs from it.`);
      return found[0];
    })
    .join("\n");
}

/** The setup as ordered statements, to be run in one transaction. */
export function setupSql(input: { tablesSql: string; seedSql: string; rolePassword: string; role?: string }): string[] {
  const role = input.role ?? AI_ADOPTION_ROLE;
  if (!/^[\w-]+$/.test(input.rolePassword) || !/^\w+$/.test(role)) throw new Error("Unexpected characters in the generated login.");
  return [
    "CREATE SCHEMA ai_adoption",
    "SET LOCAL search_path TO ai_adoption",
    input.tablesSql,
    input.seedSql,
    "CREATE TABLE ai_adoption._prisma_migrations (LIKE public._prisma_migrations INCLUDING ALL)",
    "INSERT INTO ai_adoption._prisma_migrations SELECT * FROM public._prisma_migrations",
    `CREATE ROLE ${role} LOGIN PASSWORD '${input.rolePassword}'`,
    `GRANT USAGE ON SCHEMA ai_adoption TO ${role}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ai_adoption TO ${role}`,
    `REVOKE INSERT, UPDATE, DELETE ON ai_adoption._prisma_migrations FROM ${role}`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ai_adoption TO ${role}`,
    // Tables and sequences added by later migrations (run by the same owner login as this setup).
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ai_adoption GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ai_adoption GRANT USAGE, SELECT ON SEQUENCES TO ${role}`,
    `ALTER ROLE ${role} SET search_path = ai_adoption`, // so plain SQL in the shared code reaches these tables
  ];
}

export interface SetupOptions {
  databaseUrl: string | undefined;
  directUrl: string | undefined;
  adminPassword: string | undefined;
  /** Where the new connection string is written. It is never printed. */
  outFile: string;
  apply: boolean;
  role?: string;
  print?: (line: string) => void;
}

/** Throws with a plain reason, before changing anything, when the database or the settings are not as expected. */
export async function runAiAdoptionSetup(options: SetupOptions): Promise<void> {
  const { outFile, print = console.log, role = AI_ADOPTION_ROLE } = options;
  const databaseUrl = options.databaseUrl?.trim();
  if (!databaseUrl) throw new Error("Set DATABASE_URL (the app's own connection).");
  if (!options.directUrl?.trim()) throw new Error("Set DIRECT_URL to the direct (non-pooled) address of the same database.");
  const { url, pooled } = resolveMigrationUrl({ DATABASE_URL: databaseUrl, DIRECT_URL: options.directUrl });
  if (pooled) throw new Error('DIRECT_URL is a pooled address. Use the direct one (the same URL without "-pooler").');
  const password = options.adminPassword?.trim();
  if (!password) throw new Error(`Set AI_ADOPTION_ADMIN_PASSWORD to the password for ${AI_ADOPTION_USERNAME}.`);
  if (existsSync(outFile)) throw new Error(`${outFile} already exists. Move it away first.`);

  const target = new URL(url!);
  print(`Database: ${target.hostname}${target.pathname}`);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await checkDatabase(client, role);
    print("Will create, in one transaction:");
    print("  - the ai_adoption area with its own copy of every table (empty)");
    print("  - the fixed lists the CRM needs: call outcomes and the three built-in segments");
    print(`  - a database login, ${role}, that can use only that area`);
    print(`  - the CRM user ${AI_ADOPTION_USERNAME} (Admin of the AI Adoption side only)`);
    print(`  - ${outFile}, holding the new connection string`);
    if (!options.apply) return print("Nothing was changed. Run again with --apply to do it.");
    await apply(client, { databaseUrl, password, outFile, role });
    print(`Done. The connection string is in ${outFile}: set it on the server as AI_ADOPTION_DATABASE_URL, then delete the file.`);
  } finally {
    await client.end();
  }
}

async function checkDatabase(client: pg.Client, role: string): Promise<void> {
  const exists = async (sql: string, value: string) => (await client.query(sql, [value])).rowCount! > 0;
  if (await exists("SELECT 1 FROM pg_namespace WHERE nspname = $1", "ai_adoption")) throw new Error("AI Adoption is already set up in this database (the ai_adoption area exists).");
  if (await exists("SELECT 1 FROM pg_roles WHERE rolname = $1", role)) throw new Error(`The database login ${role} already exists.`);
  if (await exists("SELECT 1 FROM public.users WHERE username = $1", AI_ADOPTION_USERNAME)) throw new Error(`The main CRM already has a user called ${AI_ADOPTION_USERNAME}.`);

  // The new tables come from this copy of the code, and the main side's migration history is copied: both must describe the same version.
  const inCode = readdirSync("prisma/migrations").filter((entry) => /^\d/.test(entry));
  const { rows } = await client.query<{ migration_name: string }>("SELECT migration_name FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL");
  const applied = rows.map((row) => row.migration_name);
  const notApplied = inCode.filter((entry) => !applied.includes(entry));
  if (notApplied.length > 0) throw new Error(`The main CRM has migrations that are not applied yet: ${notApplied.join(", ")}. Run npm run db:deploy first.`);
  const notInCode = applied.filter((entry) => !inCode.includes(entry));
  if (notInCode.length > 0) throw new Error(`The database has migrations this copy of the code does not have: ${notInCode.join(", ")}. Update the code first.`);
}

async function apply(client: pg.Client, input: { databaseUrl: string; password: string; outFile: string; role: string }): Promise<void> {
  const rolePassword = randomBytes(32).toString("base64url");
  const statements = setupSql({ tablesSql: generateTablesSql(), seedSql: generateSeedSql(), rolePassword, role: input.role });
  const passwordHash = await hashPassword(input.password);
  const connection = new URL(input.databaseUrl); // the app's (pooled) address, with the new login
  connection.username = input.role;
  connection.password = rolePassword;

  let fileWritten = false;
  await client.query("BEGIN");
  try {
    for (const statement of statements) await client.query(statement);
    await client.query("INSERT INTO ai_adoption.users (id, name, username, password_hash, role, updated_at) VALUES (gen_random_uuid(), 'AI Adoption', $1, $2, 'ADMIN', now())", [AI_ADOPTION_USERNAME, passwordHash]);
    // Written before the commit: the login's password exists nowhere else, so a file that cannot be written must undo everything.
    writeFileSync(input.outFile, `AI_ADOPTION_DATABASE_URL="${connection.href}"\n`, { flag: "wx", mode: 0o600 });
    fileWritten = true;
    await client.query("COMMIT");
  } catch (error) {
    if (fileWritten) rmSync(input.outFile, { force: true });
    await client.query("ROLLBACK").catch(() => undefined); // a lost connection rolls back by itself
    throw error;
  }
}
