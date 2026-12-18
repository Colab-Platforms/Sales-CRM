// Regression: CallerDesk refusing a call ("Agent on break/Inactive. Call not allowed") used to surface as a 500, which the API replaces with "Something went wrong on the server" + a reference.
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { sendResponse } from "../../utils/responseUtils.js";

process.env.CALLERDESK_API_KEY = "test-key";
const { triggerClickToCall } = await import("./callerdesk.client.js");
const input = { agentNumber: "9000000001", customerNumber: "9000000002", callerId: "9000000003", leadId: "lead" };
const reply = (status: number, body: unknown) => mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(body), { status }));
const fakeRes = () => {
  const out: { status?: number; body?: { message: string } } = {};
  const res = { locals: {}, setHeader() {}, status(s: number) { out.status = s; return this; }, json(b: { message: string }) { out.body = b; return this; } };
  return { res: res as never, out };
};

describe("CallerDesk click-to-call rejection", () => {
  beforeEach(() => mock.restoreAll());
  afterEach(() => mock.restoreAll());

  it("agent on break/inactive: a 4xx with CallerDesk's reason, which the API shows to the user instead of the generic server error", async () => {
    reply(200, { type: "error", message: "Agent on break/Inactive. Call not allowed" });
    const error = await triggerClickToCall(input).then(() => null, (e: Error & { statusCode?: number }) => e);
    assert.ok(error);
    assert.equal(error.statusCode, 409);
    assert.match(error.message, /Agent on break\/Inactive\. Call not allowed/);
    const { res, out } = fakeRes();
    sendResponse(res, false, null, error.message, error.statusCode!);
    assert.equal(out.status, 409);
    assert.match(out.body!.message, /Agent on break\/Inactive/);
    assert.doesNotMatch(out.body!.message, /Something went wrong/);
  });

  it("a CallerDesk outage (5xx / unreadable answer) is a plain 502, never a raw provider body", async () => {
    reply(503, { type: "error", message: "upstream exploded at host 10.0.0.1" });
    const error = await triggerClickToCall(input).then(() => null, (e: Error & { statusCode?: number }) => e);
    assert.equal(error?.statusCode, 502);
    assert.doesNotMatch(error!.message, /10\.0\.0\.1/);
  });

  it("a successful call still returns the provider call id", async () => {
    reply(200, { type: "success", message: "ok", campid: 4242 });
    assert.equal((await triggerClickToCall(input)).providerCallId, "4242");
  });
});
