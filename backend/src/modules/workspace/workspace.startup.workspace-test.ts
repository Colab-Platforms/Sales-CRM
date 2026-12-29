// AI Adoption is switched on only after its database proves it is separate and up to date; anything else leaves it off and the main CRM working.
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type { PrismaClient } from "../../../generated/prisma/client.js";
import type { AiAdoptionHealth } from "./workspace.startup.js";
import { query, startWorkspaceDatabase } from "./workspace.testkit.js";

const database = await startWorkspaceDatabase();
const { createDatabaseClient, isAiAdoptionEnabled, mainClient } = await import("./workspace.clients.js");
const { runInWorkspace } = await import("./workspace.context.js");
const { checkAiAdoption, startAiAdoption, stopAiAdoption } = await import("./workspace.startup.js");
const { prisma } = await import("../../lib/prisma.js");

const role = new URL(database.aiUrl).username;
const reasonOf = (health: AiAdoptionHealth) => (health.ok ? "" : health.reason);
const migration = (schema: string, name: string, finished = "now()") => query(database.adminUrl, `INSERT INTO ${schema}._prisma_migrations (id, checksum, finished_at, migration_name) VALUES (gen_random_uuid(), 'x', ${finished}, '${name}')`);

let ai: PrismaClient;
before(() => {
  ai = createDatabaseClient(database.aiUrl, { schema: "ai_adoption" });
});
beforeEach(() => query(database.adminUrl, "DELETE FROM public._prisma_migrations; DELETE FROM ai_adoption._prisma_migrations"));
afterEach(() => stopAiAdoption());
after(async () => {
  await mainClient.$disconnect();
  await ai.$disconnect();
  await database.stop();
});

/** Everything printed while `work` runs. */
async function printed(t: { mock: { method: typeof import("node:test").mock.method } }, work: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  for (const level of ["log", "warn", "error"] as const) t.mock.method(console, level, (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  await work();
  return lines.join("\n");
}

describe("the check before AI Adoption is switched on", () => {
  it("passes when the tables are separate and up to date", async () => {
    await migration("public", "20260101000000_a");
    await migration("ai_adoption", "20260101000000_a");
    assert.deepEqual(await checkAiAdoption(mainClient, ai), { ok: true });
  });

  it("reports missing migrations, counting only the ones that finished", async () => {
    await migration("public", "20990101000000_new");
    await migration("public", "20990102000000_failed", "NULL");
    await migration("ai_adoption", "20990101000000_new", "NULL");
    assert.deepEqual(await checkAiAdoption(mainClient, ai), { ok: false, reason: "AI Adoption is missing migrations: 20990101000000_new. Run npm run db:deploy:ai" });
  });

  it("refuses a login that can read any main table", async () => {
    await query(database.adminUrl, `GRANT SELECT ON public.leads TO ${role}`);
    try {
      assert.match(reasonOf(await checkAiAdoption(mainClient, ai)), /can read the main CRM's tables \(leads\)/);
    } finally {
      await query(database.adminUrl, `REVOKE SELECT ON public.leads FROM ${role}`);
    }
  });

  it("refuses a login whose plain SQL would not reach the ai_adoption tables", async () => {
    const owner = createDatabaseClient(database.adminUrl, { schema: "ai_adoption" });
    try {
      assert.match(reasonOf(await checkAiAdoption(mainClient, owner)), /uses "public" by default instead of "ai_adoption"/);
    } finally {
      await owner.$disconnect();
    }
  });
});

describe("switching AI Adoption on", () => {
  it("does nothing, silently, when it is not configured", async (t) => {
    assert.equal(await printed(t, () => startAiAdoption({})), "");
    assert.equal(isAiAdoptionEnabled(), false);
  });

  it("is ready when the check passes", async (t) => {
    assert.match(await printed(t, () => startAiAdoption({ AI_ADOPTION_DATABASE_URL: database.aiUrl })), /AI Adoption: ready/);
    assert.equal(isAiAdoptionEnabled(), true);
    assert.equal(await runInWorkspace("ai_adoption", () => prisma.user.count()), 0);
  });

  it("stays off, says why without the password, and leaves main working when its database is unreachable", async (t) => {
    const output = await printed(t, () => startAiAdoption({ AI_ADOPTION_DATABASE_URL: "postgresql://someone:s3cretvalue@127.0.0.1:1/none" }));
    assert.match(output, /AI Adoption: OFF - /);
    assert.doesNotMatch(output, /s3cretvalue/);
    assert.equal(isAiAdoptionEnabled(), false);
    assert.equal(await prisma.user.count(), 0);
  });

  it("stays off for a value that is not a connection URL, without printing it", async (t) => {
    const output = await printed(t, () => startAiAdoption({ AI_ADOPTION_DATABASE_URL: "s3cretvalue" }));
    assert.match(output, /AI Adoption: OFF - /);
    assert.doesNotMatch(output, /s3cretvalue/);
  });

  it("switches itself on once the problem is gone, and then starts what the server start had to leave out, once", async (t) => {
    await migration("public", "20990101000000_new");
    const lateStarts: boolean[] = [];
    const onLateStart = () => void lateStarts.push(isAiAdoptionEnabled());
    await printed(t, () => startAiAdoption({ AI_ADOPTION_DATABASE_URL: database.aiUrl }, { retryMs: 50, onLateStart }));
    assert.equal(isAiAdoptionEnabled(), false);
    await migration("ai_adoption", "20990101000000_new");
    for (let i = 0; i < 100 && !isAiAdoptionEnabled(); i++) await new Promise((done) => setTimeout(done, 50));
    assert.equal(isAiAdoptionEnabled(), true);
    await new Promise((done) => setTimeout(done, 150));
    assert.deepEqual(lateStarts, [true]);

    await printed(t, () => startAiAdoption({ AI_ADOPTION_DATABASE_URL: database.aiUrl }, { onLateStart })); // ready at once: the server start does it itself
    assert.deepEqual(lateStarts, [true]);
  });
});

