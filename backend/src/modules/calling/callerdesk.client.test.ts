// Regression: CallerDesk refusing a call ("Agent on break/Inactive. Call not allowed") used to surface as a 500, which the API replaces with "Something went wrong on the server" + a reference.
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { sendResponse } from "../../utils/responseUtils.js";

process.env.CALLERDESK_API_KEY = "test-key";
const { triggerClickToCall, normalizeAgentNumber } = await import("./callerdesk.client.js");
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

describe("agent number normalisation (CallerDesk registers agents by the bare 10-digit number)", () => {
  beforeEach(() => mock.restoreAll());
  afterEach(() => mock.restoreAll());

  it("converts every supported format to the same 10 digits", () => {
    for (const ok of ["9876543210", "+919876543210", "919876543210", "+91 98765 43210", "+91-98765-43210", "91 9876543210", "(+91) 98765-43210", "09876543210", "0 98765 43210", " 9876543210 ", "98765.43210"]) {
      assert.equal(normalizeAgentNumber(ok), "9876543210", ok);
    }
  });
  it("leaves an already-correct 10-digit number alone, including one that does not start 6-9 (existing behaviour)", () => {
    assert.equal(normalizeAgentNumber("1234567890"), "1234567890");
  });
  it("rejects invalid or ambiguous input instead of guessing", () => {
    for (const bad of [null, undefined, "", "   ", "+", "abc", "98765abc10", "987654321", "98765432101", "9876543210123", "+9876543210", "+09876543210", "+0919876543210", "0919876543210", "009198765432100", "911234567890", "01234567890", "+911234567890", "++919876543210", "91+9876543210", "9876543210+", "9876-5432-1x", "१२३४५६७८९०"]) {
      assert.equal(normalizeAgentNumber(bad as never), null, String(bad));
    }
  });
  it("sends CallerDesk the normalised 10 digits as calling_party_a, with the rest of the request unchanged", async () => {
    const fetchMock = reply(200, { type: "success", message: "ok", campid: 7 });
    await triggerClickToCall({ ...input, agentNumber: "+91 90000 00001" });
    const url = new URL(String(fetchMock.mock.calls[0]!.arguments[0]));
    assert.equal(url.searchParams.get("calling_party_a"), "9000000001");
    assert.equal(url.searchParams.get("calling_party_b"), "9000000002");
    assert.equal(url.searchParams.get("deskphone"), "9000000003");
    assert.equal(url.searchParams.get("call_from_did"), "1");
  });
  it("an invalid agent number is refused with a clear 400 and CallerDesk is never contacted", async () => {
    const fetchMock = reply(200, { type: "success", message: "ok", campid: 7 });
    const error = await triggerClickToCall({ ...input, agentNumber: "12345" }).then(() => null, (e: Error & { statusCode?: number }) => e);
    assert.equal(error?.statusCode, 400);
    assert.match(error!.message, /valid 10-digit mobile number/);
    assert.doesNotMatch(error!.message, /12345/, "the number is not echoed");
    assert.equal(fetchMock.mock.calls.length, 0);
  });
});
