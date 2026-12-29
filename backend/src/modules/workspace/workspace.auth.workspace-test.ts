// One login page, two sides: the real API routes over HTTP, on a database holding both table sets.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import type { PrismaClient } from "../../../generated/prisma/client.js";
import { query, startWorkspaceDatabase } from "./workspace.testkit.js";

const database = await startWorkspaceDatabase();
Object.assign(process.env, { SHOPIFY_STORE_DOMAIN: "test-store.myshopify.com", SHOPIFY_ACCESS_TOKEN: "test-token", SHOPIFY_API_VERSION: "2026-07" });
const { runInWorkspace } = await import("./workspace.context.js");
const { createDatabaseClient, mainClient, setAiAdoptionClient } = await import("./workspace.clients.js");
const { prisma } = await import("../../lib/prisma.js");
const { hashPassword } = await import("../../lib/password.js");
const { signToken, verifyToken } = await import("../../lib/jwt.js");
const { errorHandler } = await import("../../middlewares/errorHandler.js");
const { requestId } = await import("../../middlewares/requestId.js");
const { loadShopifyConfig, ShopifyConfigError } = await import("../shopify/shopify.config.js");
const { loadCashfreeConfig, CashfreeConfigError } = await import("../cashfree/cashfree.config.js");
const { loadShiprocketConfig, ShiprocketConfigError } = await import("../shiprocket/shiprocket.config.js");
const { getLiveTracking } = await import("../shiprocket/shiprocket.live-tracking.js");
const { loadFastrrRecoveryConfig, FastrrRecoveryConfigError } = await import("../fastrr-recovery/fastrr-recovery.config.js");
const { loadFastrrConfig, FastrrConfigError } = await import("../offers/fastrr.config.js");
const { triggerClickToCall } = await import("../calling/callerdesk.client.js");
const routes = (await import("../../routes.js")).default;

const PASSWORD = "Example@Pass1";
const PHONE = "9876543210";
const inAi = <T>(work: () => Promise<T>) => runInWorkspace("ai_adoption", work);
let ai: PrismaClient;
let server: Server;
let base = "";
const leadIds = { main: "", ai_adoption: "" };

before(async () => {
  ai = createDatabaseClient(database.aiUrl, { schema: "ai_adoption" });
  setAiAdoptionClient(ai);
  const passwordHash = await hashPassword(PASSWORD);
  const fill = async (side: keyof typeof leadIds, username: string, leads: number) => {
    await prisma.user.create({ data: { name: username, username, role: "ADMIN", passwordHash } });
    const source = await prisma.source.create({ data: { name: "Import", type: "CSV", status: "ACTIVE" } });
    for (let i = 0; i < leads; i++) leadIds[side] = (await prisma.lead.create({ data: { leadNumber: `${side}-${i}`, firstName: side, mobile: i === leads - 1 ? PHONE : `900000000${i}`, sourceId: source.id } })).id;
  };
  await fill("main", "main_admin", 5);
  await inAi(() => fill("ai_adoption", "ai_adaption", 2));
  const app = express().use(requestId).use(express.json()).use("/api", routes).use(errorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
beforeEach(() => setAiAdoptionClient(ai));
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await mainClient.$disconnect();
  await ai.$disconnect();
  await database.stop();
});

interface Answer { status: number; data: any; message: string; cookie: string | null }
async function call(method: string, path: string, options: { token?: string; cookie?: string | null; body?: unknown } = {}): Promise<Answer> {
  const headers: Record<string, string> = { "x-requested-with": "test" };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.cookie = `crm_refresh=${options.cookie}`;
  if (options.body) headers["content-type"] = "application/json";
  const response = await fetch(base + path, { method, headers, body: options.body ? JSON.stringify(options.body) : undefined });
  const json = (await response.json()) as { data: unknown; message: string };
  return { status: response.status, data: json.data, message: json.message, cookie: /crm_refresh=([^;]*)/.exec(response.headers.get("set-cookie") ?? "")?.[1] ?? null };
}
const login = (username: string, password = PASSWORD) => call("POST", "/auth/login", { body: { username, password } });
const liveTokens = async (schema: string) => (await query<{ n: number }>(database.adminUrl, `SELECT count(*)::int n FROM ${schema}.refresh_tokens WHERE revoked_at IS NULL`))[0]!.n;

describe("signing in", () => {
  it("sends AI_ADAPTION to the AI Adoption data", async () => {
    const { status, data } = await login("AI_ADAPTION");
    assert.equal(status, 200);
    assert.equal(data.user.workspace, "ai_adoption");
    const token = data.accessToken as string;
    assert.equal((await call("GET", "/dashboard", { token })).data.totalLeads, 2);
    assert.equal((await call("GET", "/auth/me", { token })).data.workspace, "ai_adoption");
    assert.deepEqual((await call("GET", "/admin/admins", { token })).data.map((user: { username: string }) => user.username), ["ai_adaption"]);
  });

  it("changes nothing for a main user, whose token and profile look as before", async () => {
    const { data } = await login("main_admin");
    assert.equal("workspace" in data.user, false);
    assert.equal("ws" in verifyToken(data.accessToken), false);
    assert.equal((await call("GET", "/dashboard", { token: data.accessToken })).data.totalLeads, 5);
  });

  it("treats a token from before this feature as main", async () => {
    const { id } = await prisma.user.findFirstOrThrow({ where: { username: "main_admin" } });
    assert.equal((await call("GET", "/dashboard", { token: signToken({ sub: id, role: "ADMIN", username: "main_admin" }) })).data.totalLeads, 5);
  });

  it("refuses a wrong password the same way on both sides", async () => {
    for (const username of ["main_admin", "ai_adaption", "nobody"]) {
      const { status, message } = await login(username, "wrong-password");
      assert.deepEqual([status, message], [401, "Invalid username or password"]);
    }
  });

  it("renews and ends an AI session only in the AI tables", async () => {
    const main = await login("main_admin");
    const mainBefore = await liveTokens("public");
    const first = await login("ai_adaption");
    assert.match(first.cookie!, /^ai_adoption\./);
    assert.doesNotMatch(main.cookie!, /\./);
    const second = await call("POST", "/auth/refresh", { cookie: first.cookie });
    assert.equal(second.status, 200);
    assert.equal(second.data.user.workspace, "ai_adoption");
    assert.equal(verifyToken(second.data.accessToken).ws, "ai_adoption");
    assert.match(second.cookie!, /^ai_adoption\./);
    const aiBefore = await liveTokens("ai_adoption");
    assert.equal((await call("POST", "/auth/logout", { cookie: second.cookie })).status, 200);
    assert.equal(await liveTokens("ai_adoption"), aiBefore - 1);
    assert.equal(await liveTokens("public"), mainBefore);
    assert.equal((await call("POST", "/auth/refresh", { cookie: second.cookie })).status, 401);
    assert.equal((await call("POST", "/auth/refresh", { cookie: main.cookie })).data.user.username, "main_admin");
  });

  it("while AI Adoption is off, refuses its login and its sessions, and main still works", async () => {
    const session = await login("ai_adaption");
    setAiAdoptionClient(null);
    const again = await login("ai_adaption");
    assert.deepEqual([again.status, again.message], [401, "Invalid username or password"]);
    assert.equal((await call("GET", "/dashboard", { token: session.data.accessToken })).status, 401);
    assert.equal((await call("POST", "/auth/refresh", { cookie: session.cookie })).status, 401);
    assert.equal((await login("main_admin")).status, 200);
  });
});

describe("what each login can reach", () => {
  it("refuses hidden modules to AI Adoption, not to main", async () => {
    const aiToken = (await login("ai_adaption")).data.accessToken;
    const mainToken = (await login("main_admin")).data.accessToken;
    for (const path of ["/orders", "/tickets/open-count", "/whatsapp/automations"]) {
      const { status, message } = await call("GET", path, { token: aiToken });
      assert.deepEqual([status, message], [403, "This is not available in AI Adoption."]);
      assert.equal((await call("GET", path, { token: mainToken })).status, 200, path);
    }
  });

  it("cannot open a main lead by its id", async () => {
    const token = (await login("ai_adaption")).data.accessToken;
    assert.equal((await call("GET", `/lead/leads/${leadIds.main}`, { token })).status, 404);
    assert.equal((await call("GET", `/lead/leads/${leadIds.ai_adoption}`, { token })).status, 200);
  });

  it("keeps usernames unique across both sides, so a login is never ambiguous", async () => {
    const aiToken = (await login("ai_adaption")).data.accessToken;
    const mainToken = (await login("main_admin")).data.accessToken;
    const manager = (username: string) => ({ name: "New Manager", username, phone: "9811111111", password: PASSWORD });
    for (const [token, taken] of [[mainToken, "ai_adaption"], [aiToken, "main_admin"]] as const) {
      const { status, message } = await call("POST", "/admin/managers", { token, body: manager(taken) });
      assert.deepEqual([status, message], [409, "Username already in use"]);
    }
    const created = await call("POST", "/admin/managers", { token: aiToken, body: manager("ai_manager") });
    assert.equal(created.status, 201);
    assert.equal(await prisma.user.count({ where: { username: "ai_manager" } }), 0);
    assert.equal((await call("PATCH", `/admin/managers/${created.data.id}`, { token: aiToken, body: { username: "main_admin" } })).status, 409);
  });
});

describe("outside services", () => {
  it("never shows AI Adoption a customer that main loaded from Shopify", async (t) => {
    const realFetch = globalThis.fetch;
    let shopifyCalls = 0;
    const node = { id: "gid://shopify/Customer/7", firstName: "Shop", lastName: "Customer", email: null, phone: `+91${PHONE}`, numberOfOrders: "3", amountSpent: { amount: "10.0", currencyCode: "INR" }, defaultAddress: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes("myshopify.com")) return realFetch(input, init);
      shopifyCalls++;
      return Response.json({ data: { customers: { nodes: [node], edges: [{ cursor: "c", node }], pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: "c", endCursor: "c" } } } });
    });
    const customer = async (username: string, id: string) => {
      const answer = await call("GET", `/whatsapp/conversations/${id}/customer`, { token: (await login(username)).data.accessToken });
      assert.equal(answer.status, 200, answer.message);
      return answer.data.shopifyCustomer;
    };
    assert.equal((await customer("main_admin", leadIds.main)).name, "Shop Customer");
    assert.equal(await customer("ai_adaption", leadIds.ai_adoption), null);
    assert.equal(shopifyCalls, 1);
  });

  it("are switched off on the AI Adoption side", async (t) => {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => assert.fail("an outside service was called"));
    const configs: [() => unknown, new (message: string) => Error][] = [
      [loadShopifyConfig, ShopifyConfigError], [loadCashfreeConfig, CashfreeConfigError], [loadShiprocketConfig, ShiprocketConfigError],
      [loadFastrrRecoveryConfig, FastrrRecoveryConfigError], [loadFastrrConfig, FastrrConfigError],
    ];
    for (const [load, ErrorType] of configs) {
      assert.throws(() => runInWorkspace("ai_adoption", load), (error: Error) => error instanceof ErrorType && /is not available in AI Adoption$/.test(error.message));
    }
    await assert.rejects(inAi(() => triggerClickToCall({ agentNumber: PHONE, customerNumber: PHONE, callerId: "1", leadId: "1" })), /CallerDesk is not available in AI Adoption/);
    assert.deepEqual(await inAi(() => getLiveTracking("AWB1")), { tracking: null, error: "Shiprocket is not configured" });
    assert.equal(fetchMock.mock.callCount(), 0);
  });
});
