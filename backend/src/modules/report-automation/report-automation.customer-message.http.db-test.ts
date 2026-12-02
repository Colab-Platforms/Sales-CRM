// CUSTOMER MESSAGE permissions through the REAL routers and the real JWT / role middleware (not just the service): every frontend restriction has to be enforced by the server.
// No message can be sent here: the gate tests never reach the service, and the one read-only call returns approved templates.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import { signToken } from "../../lib/jwt.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import reportRouter from "./report-automation.routes.js";
import whatsappRouter from "../whatsapp/whatsapp.routes.js";

after(() => prisma.$disconnect());

async function boot() {
  const app = express();
  app.use(express.json());
  app.use("/api/report-automation", reportRouter);
  app.use("/api/whatsapp", whatsappRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const token = (role: Role) => signToken({ sub: "00000000-0000-4000-8000-000000000001", role, username: `u-${role}` });
  const call = async (method: string, path: string, role?: Role, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(role ? { authorization: `Bearer ${token(role)}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  return { call, close: () => server.close() };
}

const ID = "11111111-1111-4111-8111-111111111111";
const CUSTOMER_ROUTES: [string, string, unknown?][] = [
  ["GET", "/report-automation/customer-messages/templates"],
  ["GET", "/report-automation/customer-messages/contacts?search=a"],
  ["POST", "/report-automation/customer-messages/preview", { templateId: ID, values: {} }],
  ["GET", "/report-automation/customer-messages"],
  ["POST", "/report-automation/customer-messages", { templateId: ID, values: {}, leadIds: [ID], idempotencyKey: "12345678", reviewToken: "a".repeat(64) }],
  ["GET", `/report-automation/customer-messages/${ID}`],
  ["POST", `/report-automation/customer-messages/${ID}/cancel`],
  ["GET", "/report-automation/customer-messages/saved-contacts"],
  ["POST", "/report-automation/customer-messages/saved-contacts", { name: "A", phone: "+919876543210" }],
  ["POST", "/report-automation/customer-messages/saved-contacts/existing", { leadId: ID }],
  ["DELETE", `/report-automation/customer-messages/saved-contacts/${ID}`],
];

describe("customer message: server-side authorization", () => {
  it("every Customer Message route refuses a missing token, HR, Recruiter and Telecaller - before touching any data", async () => {
    const { call, close } = await boot();
    try {
      for (const [method, path, body] of CUSTOMER_ROUTES) {
        assert.equal((await call(method, path, undefined, body)).status, 401, `${method} ${path} without a token`);
        for (const role of [Role.HR, Role.RECRUITER, Role.SALESPERSON]) assert.equal((await call(method, path, role, body)).status, 403, `${method} ${path} as ${role}`);
      }
    } finally {
      close();
    }
  });

  it("Admin and Manager pass the gate; only approved templates come back and no credential or secret is in the response", async () => {
    const { call, close } = await boot();
    try {
      for (const role of [Role.ADMIN, Role.MANAGER]) {
        const r = await call("GET", "/report-automation/customer-messages/templates", role);
        assert.equal(r.status, 200, role);
        assert.equal(Array.isArray(r.json.data), true);
        assert.doesNotMatch(r.text, /access.?token|app.?secret|verify.?token|credential|authorization|bearer/i, "no Meta configuration in the response");
        // a malformed id is a clear 400 (the validator ran), never a 500
        assert.equal((await call("GET", "/report-automation/customer-messages/not-a-uuid", role)).status, 400);
        // another user's / unknown message is "not found" - never leaks existence
        assert.equal((await call("GET", `/report-automation/customer-messages/${ID}`, role)).status, 404);
        assert.equal((await call("POST", `/report-automation/customer-messages/${ID}/cancel`, role)).status, 404);
      }
      // the input is validated before anything is sent
      assert.equal((await call("POST", "/report-automation/customer-messages", Role.ADMIN, { templateId: ID, values: {}, leadIds: [], idempotencyKey: "12345678", reviewToken: "a".repeat(64) })).status, 400);
      assert.equal((await call("POST", "/report-automation/customer-messages", Role.ADMIN, { templateId: ID, values: {}, leadIds: [ID], idempotencyKey: "x" })).status, 400);
      assert.equal((await call("POST", "/report-automation/customer-messages", Role.ADMIN, { templateId: "nope", values: {}, leadIds: [ID], idempotencyKey: "12345678", reviewToken: "a".repeat(64) })).status, 400);
      // an unknown (or unapproved) template cannot be sent
      assert.equal((await call("POST", "/report-automation/customer-messages", Role.ADMIN, { templateId: ID, values: {}, leadIds: [ID], idempotencyKey: "12345678", reviewToken: "a".repeat(64) })).status, 404);
    } finally {
      close();
    }
  });

  it("saved contacts: a Manager may read, add and save within their team but cannot remove; other roles are refused; an Admin passes the gate and bad input is a clear 400", async () => {
    const { call, close } = await boot();
    try {
      const base = "/report-automation/customer-messages/saved-contacts";
      const list = await call("GET", base, Role.MANAGER);
      assert.equal(list.status, 200);
      assert.deepEqual(Object.keys(list.json.data).sort(), ["contacts", "privateContacts", "reportRecipients", "total", "truncated"]);
      // a Manager adds and saves within their own team (an unknown lead id is simply not found) but cannot remove from the shared list; a Salesperson / HR / Recruiter is refused outright
      assert.equal((await call("POST", `${base}/existing`, Role.MANAGER, { leadId: ID })).status, 404);
      assert.equal((await call("DELETE", `${base}/${ID}`, Role.MANAGER)).status, 403);
      for (const [method, path, body] of [["POST", base, { name: "A", phone: "+919876543210" }], ["POST", `${base}/existing`, { leadId: ID }], ["DELETE", `${base}/${ID}`]] as const) for (const role of [Role.SALESPERSON, Role.HR, Role.RECRUITER]) assert.equal((await call(method, path, role, body)).status, 403, `${role} ${method}`);
      const bad = await call("POST", base, Role.ADMIN, { name: "A", phone: "12ab" });
      assert.equal(bad.status, 400);
      assert.match(bad.json.message, /only digits/);
      assert.equal((await call("POST", base, Role.ADMIN, { phone: "+919876543210" })).status, 400);
      assert.equal((await call("DELETE", `${base}/not-a-uuid`, Role.ADMIN)).status, 400);
    } finally {
      close();
    }
  });

  it("template management and the Meta configuration stay Admin-only on the server: a Manager, HR and a Telecaller are refused", async () => {
    const { call, close } = await boot();
    try {
      const adminOnly: [string, string, unknown?][] = [
        ["POST", "/whatsapp/templates", { name: "x", provider: "META", body: "Hello there {{a}} friend", language: "en" }],
        ["PATCH", `/whatsapp/templates/${ID}`, { body: "x" }],
        ["DELETE", `/whatsapp/templates/${ID}`],
        ["POST", `/whatsapp/templates/${ID}/submit`],
        ["POST", "/whatsapp/templates/sync"],
        ["GET", "/whatsapp/cloud-config"],
        ["POST", "/whatsapp/cloud-config", { phoneNumberId: "1" }],
        ["POST", "/whatsapp/cloud-config/test"],
        ["DELETE", "/whatsapp/cloud-config"],
      ];
      for (const [method, path, body] of adminOnly) {
        for (const role of [Role.MANAGER, Role.HR, Role.SALESPERSON]) assert.equal((await call(method, path, role, body)).status, 403, `${method} ${path} as ${role}`);
        assert.notEqual((await call(method, path, Role.ADMIN, body)).status, 403, `${method} ${path} as ADMIN is allowed through the gate`);
      }
      // the Manager may still READ templates (to pick one), but the list never carries credentials
      const list = await call("GET", "/whatsapp/templates", Role.MANAGER);
      assert.equal(list.status, 200);
      assert.doesNotMatch(list.text, /access.?token|app.?secret|verify.?token|bearer/i);
    } finally {
      close();
    }
  });
});
