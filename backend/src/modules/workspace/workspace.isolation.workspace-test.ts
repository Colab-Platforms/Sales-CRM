// The one `prisma` every module imports must reach the table set of the side the request or job belongs to - and never the other one.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import type { PrismaClient } from "../../../generated/prisma/client.js";
import type { Workspace } from "./workspace.context.js";
import { query, startWorkspaceDatabase } from "./workspace.testkit.js";

const database = await startWorkspaceDatabase();
const { currentWorkspace, runInWorkspace } = await import("./workspace.context.js");
const { createDatabaseClient, setAiAdoptionClient } = await import("./workspace.clients.js");
const { prisma } = await import("../../lib/prisma.js");
const { logger } = await import("../../utils/logger.js");
const { ttlCache } = await import("../../utils/ttlCache.js");
const { leadImportUpload } = await import("../../middlewares/upload.js");
const { cachedDuplicateCheckoutIds } = await import("../orders/abandoned.dashboard.canonical.js");

let ai: PrismaClient;
before(() => {
  ai = createDatabaseClient(database.aiUrl, { schema: "ai_adoption" });
});
beforeEach(() => setAiAdoptionClient(ai));
after(async () => {
  await prisma.$disconnect();
  await ai.$disconnect();
  await database.stop();
});

const rawUsers = (side: Workspace) => runInWorkspace(side, async () => (await prisma.$queryRaw<{ c: number }[]>`SELECT count(*)::int c FROM users`)[0]!.c);

describe("two table sets behind one prisma", () => {
  it("is the main side unless something says otherwise", () => {
    assert.equal(currentWorkspace(), "main");
  });

  it("keeps typed, raw and transaction queries on their own side", async () => {
    await runInWorkspace("ai_adoption", () => prisma.user.create({ data: { name: "AI", username: "ai_adaption", role: "ADMIN" } }).then());
    assert.equal(await prisma.user.count(), 0);
    assert.equal(await rawUsers("main"), 0);
    assert.equal(await rawUsers("ai_adoption"), 1);
    await runInWorkspace("ai_adoption", () => prisma.$transaction((tx) => tx.user.create({ data: { name: "T", username: "in_tx", role: "MANAGER" } })));
    assert.equal(await rawUsers("ai_adoption"), 2);
    assert.equal(await rawUsers("main"), 0);
  });

  it("connects AI Adoption with a login that cannot touch the main tables", async () => {
    await assert.rejects(query(database.aiUrl, "SELECT 1 FROM public.users"), /permission denied/);
    await assert.rejects(query(database.aiUrl, "DELETE FROM public.leads"), /permission denied/);
  });

  it("refuses ai_adoption queries while the feature is off", async () => {
    setAiAdoptionClient(null);
    await assert.rejects(async () => runInWorkspace("ai_adoption", () => prisma.user.count()), /AI Adoption is not available/);
    assert.equal(await prisma.user.count(), 0);
  });

  it("keeps the side after a file upload", async () => {
    const app = express();
    app.post("/", (_req, _res, next) => runInWorkspace("ai_adoption", next), leadImportUpload.single("file"), (_req, res) => void res.json({ side: currentWorkspace() }));
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise((done) => server.once("listening", done));
      const form = new FormData();
      form.append("file", new Blob([`name,mobile\n${"A,9876543210\n".repeat(20_000)}`], { type: "text/csv" }), "leads.csv");
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: "POST", body: form });
      assert.deepEqual(await response.json(), { side: "ai_adoption" });
    } finally {
      server.close();
    }
  });

  it("marks AI Adoption log lines and leaves main ones as they were", (t) => {
    const lines: string[] = [];
    t.mock.method(console, "log", (line: string) => void lines.push(line));
    logger.info("hello");
    runInWorkspace("ai_adoption", () => logger.info("hello"));
    assert.match(lines[0]!, /^\[INFO\] \S+: hello$/);
    assert.match(lines[1]!, /^\[INFO\] \[ai_adoption\] \S+: hello$/);
  });
});

describe("shared caches", () => {
  it("does not reuse a cached result (Reports, Abandoned Leads items) on the other side", async () => {
    const cached = ttlCache<string>(60_000);
    const load = () => cached(prisma, "same-key", async () => currentWorkspace());
    assert.equal(await runInWorkspace("main", load), "main");
    assert.equal(await runInWorkspace("ai_adoption", load), "ai_adoption");
  });

  it("does not reuse the duplicate-checkout list on the other side", async () => {
    const start = new Date(Date.now() - 3_600_000);
    const source = await prisma.source.create({ data: { name: "Test", type: "MANUAL", status: "ACTIVE" } });
    const lead = await prisma.lead.create({ data: { leadNumber: "WS-1", firstName: "Main", sourceId: source.id } });
    const cartSnapshot = { items: [{ sku: "A", quantity: 1 }], cartValue: "499" };
    for (const minutes of [30, 20]) await prisma.abandonment.create({ data: { leadId: lead.id, type: "CHECKOUT", detectedAt: new Date(Date.now() - minutes * 60_000), cartSnapshot } });
    const duplicates = (side: Workspace) => runInWorkspace(side, () => cachedDuplicateCheckoutIds(prisma, { start }));
    assert.equal((await duplicates("main")).length, 1);
    assert.equal((await duplicates("ai_adoption")).length, 0);
  });
});
