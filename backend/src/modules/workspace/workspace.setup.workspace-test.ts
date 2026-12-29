// The one-time setup, run against a copy of the live database's structure (every migration replayed) and as an ordinary owner login, like Neon's - not a superuser.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { comparePassword } from "../../lib/password.js";
import { runAiAdoptionSetup, setupSql } from "./workspace.setup.js";
import { query, replayMigrations, SERVER } from "./workspace.testkit.js";

const suffix = randomUUID().slice(0, 8);
const name = `crm_ws_setup_${suffix}`;
const owner = `crm_ws_owner_${suffix}`;
const role = `crm_ws_app_${suffix}`; // roles are shared by the whole server, so the test does not use the real name
const ownerUrl = SERVER.replace("postgres:localtest", `${owner}:localtest`) + `/${name}`;
const folder = mkdtempSync(join(tmpdir(), "crm-ai-setup-"));
const outFile = join(folder, ".env.ai-adoption");
const PASSWORD = "Example@Pass1";

before(async () => {
  await query(`${SERVER}/postgres`, `CREATE ROLE ${owner} LOGIN CREATEROLE PASSWORD 'localtest'`);
  await query(`${SERVER}/postgres`, `CREATE DATABASE ${name} OWNER ${owner}`);
  await query(`${SERVER}/${name}`, `ALTER SCHEMA public OWNER TO ${owner}`);
  await replayMigrations(ownerUrl);
  await query(ownerUrl, "INSERT INTO users (id, name, username, role, updated_at) VALUES (gen_random_uuid(), 'Real', 'real_admin', 'ADMIN', now())");
});
after(async () => {
  await query(`${SERVER}/postgres`, `DROP DATABASE ${name} WITH (FORCE)`);
  await query(`${SERVER}/postgres`, `DROP ROLE IF EXISTS ${role}`);
  await query(`${SERVER}/postgres`, `DROP ROLE ${owner}`);
  rmSync(folder, { recursive: true, force: true });
});

let output: string[] = [];
beforeEach(() => {
  output = [];
});
const setup = (overrides: Partial<Parameters<typeof runAiAdoptionSetup>[0]> = {}) =>
  runAiAdoptionSetup({ databaseUrl: ownerUrl, directUrl: ownerUrl, adminPassword: PASSWORD, outFile, role, apply: true, print: (line) => void output.push(line), ...overrides });
const schemaExists = async () => (await query(ownerUrl, "SELECT 1 FROM pg_namespace WHERE nspname = 'ai_adoption'")).length === 1;
const mainRows = async () => (await query<{ n: number }>(ownerUrl, "SELECT ((SELECT count(*) FROM users) + (SELECT count(*) FROM segments) + (SELECT count(*) FROM call_outcomes) + (SELECT count(*) FROM coupons))::int AS n"))[0]!.n;

/** Everything about a table set that is not its rows, with the schema's own name taken out. */
async function structure(schema: string): Promise<string[]> {
  const rows = await query<{ x: string }>(
    ownerUrl,
    `SET search_path TO ${schema};
     SELECT 'column ' || table_name || '.' || column_name || ' ' || udt_name || ' ' || coalesce(character_maximum_length::text, '') || ' ' || is_nullable || ' ' || coalesce(column_default, '') AS x FROM information_schema.columns WHERE table_schema = '${schema}'
     UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = '${schema}'
     UNION ALL SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = '${schema}'::regnamespace
     UNION ALL SELECT 'trigger ' || pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT tgisinternal AND c.relnamespace = '${schema}'::regnamespace
     UNION ALL SELECT 'function ' || proname FROM pg_proc WHERE pronamespace = '${schema}'::regnamespace
     UNION ALL SELECT 'enum ' || typname || ' ' || enumlabel FROM pg_enum JOIN pg_type t ON t.oid = enumtypid WHERE typnamespace = '${schema}'::regnamespace`,
  );
  return rows.map((row) => row.x.replaceAll(`${schema}.`, "")).sort();
}

describe("AI Adoption setup", () => {
  it("never changes an existing public table", () => {
    for (const statement of setupSql({ tablesSql: "CREATE TABLE x ();", seedSql: "INSERT INTO y VALUES (1);", rolePassword: "abc", role })) assert.doesNotMatch(statement, /\b(DROP|TRUNCATE|DELETE FROM|UPDATE|ALTER TABLE)\b[^;]*\bpublic\b/i);
  });

  it("stops before connecting when something it needs is missing", async () => {
    await assert.rejects(setup({ directUrl: undefined }), /Set DIRECT_URL/);
    await assert.rejects(setup({ databaseUrl: undefined }), /Set DATABASE_URL/);
    await assert.rejects(setup({ adminPassword: " " }), /Set AI_ADOPTION_ADMIN_PASSWORD/);
    const pooled = "postgresql://u:p@ep-abc-pooler.eu-central-1.aws.neon.tech/neondb";
    await assert.rejects(setup({ databaseUrl: pooled, directUrl: pooled }), /DIRECT_URL is a pooled address/);
  });

  it("without --apply lists the steps and changes nothing", async () => {
    await setup({ apply: false });
    const text = output.join("\n");
    assert.match(text, new RegExp(`127\\.0\\.0\\.1.*${name}`));
    assert.match(text, /Nothing was changed/);
    assert.doesNotMatch(text, /localtest|Example@Pass1/);
    assert.equal(await schemaExists(), false);
    assert.equal(existsSync(outFile), false);
  });

  it("stops when the database and the code are not on the same migration", async () => {
    await query(ownerUrl, "UPDATE _prisma_migrations SET finished_at = NULL WHERE migration_name LIKE '20261226%'");
    await assert.rejects(setup(), /not applied yet: 20261226000000_lpl_distributor_segment/);
    await query(ownerUrl, "UPDATE _prisma_migrations SET finished_at = now() WHERE finished_at IS NULL; INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name) VALUES ('extra', 'x', now(), '20990101000000_newer')");
    await assert.rejects(setup(), /this copy of the code does not have: 20990101000000_newer/);
    await query(ownerUrl, "DELETE FROM _prisma_migrations WHERE id = 'extra'");
    assert.equal(await schemaExists(), false);
  });

  it("stops when the main CRM already has that username", async () => {
    await query(ownerUrl, "UPDATE users SET username = 'ai_adaption'");
    await assert.rejects(setup(), /already has a user called ai_adaption/);
    await query(ownerUrl, "UPDATE users SET username = 'real_admin'");
  });

  it("leaves nothing behind when it fails part-way", async () => {
    await assert.rejects(setup({ outFile: join(folder, "no-such-folder", "file") }));
    assert.equal(await schemaExists(), false);
    assert.equal((await query(ownerUrl, `SELECT 1 FROM pg_roles WHERE rolname = '${role}'`)).length, 0);
  });

  it("creates a complete, separate and signed-in-ready copy, and leaves main as it was", async () => {
    const rowsBefore = await mainRows();
    await setup();
    assert.deepEqual(await structure("ai_adoption"), await structure("public"));
    assert.equal(await mainRows(), rowsBefore);

    const [user, ...others] = await query<{ username: string; role: string; status: string; password_hash: string }>(ownerUrl, "SELECT username, role, status, password_hash FROM ai_adoption.users");
    assert.deepEqual([user!.username, user!.role, user!.status, others.length], ["ai_adaption", "ADMIN", "ACTIVE", 0]);
    assert.equal(await comparePassword(PASSWORD, user!.password_hash), true);
    assert.equal((await query(ownerUrl, "SELECT 1 FROM ai_adoption.call_outcomes")).length, 9);
    assert.deepEqual((await query<{ name_key: string }>(ownerUrl, "SELECT name_key FROM ai_adoption.segments ORDER BY 1")).map((s) => s.name_key), ["loyal customers", "repeat customers", "vip customers"]);

    const aiUrl = /^AI_ADOPTION_DATABASE_URL="(.+)"$/m.exec(readFileSync(outFile, "utf8"))![1]!;
    assert.doesNotMatch(output.join("\n"), new RegExp(`Example@Pass1|localtest|${new URL(aiUrl).password}`));
    assert.equal((await query<{ n: number }>(aiUrl, "SELECT count(*)::int AS n FROM users"))[0]!.n, 1); // plain SQL lands on its own tables
    await query(aiUrl, "INSERT INTO sources (id, name, type, updated_at) VALUES (gen_random_uuid(), 'S', 'MANUAL', now()); DELETE FROM sources");
    await assert.rejects(query(aiUrl, "SELECT 1 FROM public.users"), /permission denied/);
    await assert.rejects(query(aiUrl, "UPDATE _prisma_migrations SET logs = ''"), /permission denied/);
    await assert.rejects(query(aiUrl, "CREATE TABLE ai_adoption.x ()"), /permission denied/);
  });

  it("leaves nothing for Prisma to apply, and gives the login any table a later migration adds", async () => {
    const env = { ...process.env, DOTENV_PATH: join(folder, "none"), DOTENV_CONFIG_PATH: join(folder, "none"), DATABASE_URL: ownerUrl, DIRECT_URL: "" };
    const { stdout } = await promisify(execFile)(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy", "--config", "prisma.ai-adoption.config.ts"], { env });
    assert.match(stdout, /schema "ai_adoption"/);
    assert.match(stdout, /No pending migrations/);
    await query(ownerUrl, "CREATE TABLE ai_adoption.later (id int)");
    const aiUrl = /="(.+)"$/m.exec(readFileSync(outFile, "utf8"))![1]!;
    await query(aiUrl, "INSERT INTO later VALUES (1)");
  });

  it("refuses to run twice", async () => {
    await assert.rejects(setup({ outFile: join(folder, "second") }), /already set up/);
    await assert.rejects(setup(), /already exists/);
  });
});
