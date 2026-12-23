import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateLeadBulkCreate, validateLeadBulkPreview } from "./whatsapp.lead-bulk.validators.js";
import { MAX_JOB_RECIPIENTS } from "./whatsapp.lead-bulk.types.js";
import { backoffMs, isRateLimited, SEND_INTERVAL_MS } from "./whatsapp.lead-bulk.worker.js";
import { resolveTemplateVariables } from "./whatsapp.variable-resolver.js";

const T = "11111111-1111-4111-8111-111111111111";
const L = "22222222-2222-4222-8222-222222222222";

describe("bulk send request validation", () => {
  it("accepts ids or a filter, not both and not neither", () => {
    assert.equal(validateLeadBulkPreview({ leadIds: [L], templateId: T }).error, null);
    assert.equal(validateLeadBulkPreview({ filter: { workingStatus: "RINGING" }, templateId: T }).error, null);
    assert.ok(validateLeadBulkPreview({ leadIds: [L], filter: { workingStatus: "RINGING" }, templateId: T }).error);
    assert.ok(validateLeadBulkPreview({ templateId: T }).error);
  });
  it("never allows an unfiltered, whole-list send", () => {
    assert.match(validateLeadBulkPreview({ filter: {}, templateId: T }).error!.message, /at least one filter/);
  });
  it("carries every All Leads filter, AI Agent filters included, and rejects unknown keys", () => {
    assert.equal(validateLeadBulkPreview({ filter: { aiAgent: "ONLY", aiAgentIntent: "INTERESTED", bucket: "TODAY", segmentId: L }, templateId: T }).error, null);
    assert.ok(validateLeadBulkPreview({ filter: { isAdmin: true }, templateId: T }).error);
  });
  it("caps one send at 5,000 and requires an idempotency key to start it", () => {
    assert.ok(validateLeadBulkPreview({ leadIds: Array.from({ length: MAX_JOB_RECIPIENTS + 1 }, () => L), templateId: T }).error);
    assert.ok(validateLeadBulkCreate({ leadIds: [L], templateId: T }).error);
    assert.equal(validateLeadBulkCreate({ leadIds: [L], templateId: T, idempotencyKey: "key-12345678" }).error, null);
  });
});

describe("pacing and throttling", () => {
  it("sends at most about 10 a second", () => assert.ok(SEND_INTERVAL_MS >= 100));
  it("backs off exponentially and is capped", () => {
    assert.ok(backoffMs(1) === backoffMs(0) * 2);
    assert.ok(backoffMs(2) > backoffMs(1));
    assert.equal(backoffMs(50), 10 * 60_000);
    assert.equal(backoffMs(-3), backoffMs(0));
  });
  it("only a definite rate-limit refusal is treated as retryable", () => {
    assert.equal(isRateLimited("Meta Cloud API rejected the template message (HTTP 429): too many requests"), true);
    assert.equal(isRateLimited("(#130429) Rate limit hit"), true);
    assert.equal(isRateLimited("Meta Cloud API rejected the template message (HTTP 400): number is not on WhatsApp"), false);
    assert.equal(isRateLimited("Could not reach Meta Cloud API for template: timeout"), false, "a timeout may have been accepted - never re-sent");
    assert.equal(isRateLimited(null), false);
  });
});

describe("distributor_name variable", () => {
  const ctx = (firstName: string, lastName: string | null) => ({ lead: { firstName, lastName, mobile: "9", normalizedMobile: "+919", email: null }, order: null });
  it("resolves to the lead's name, like customer_name", () => {
    const r = resolveTemplateVariables(["distributor_name"], ctx("Yash", "Mhaske"));
    assert.equal(r.values.distributor_name, "Yash Mhaske");
    assert.deepEqual(r.errors, []);
  });
  it("is reported as missing (never sent blank) when the lead has no name", () => {
    const r = resolveTemplateVariables(["distributor_name"], ctx("", null));
    assert.equal(r.fields[0]!.value, null);
    assert.equal(r.errors.length, 1);
  });
});
