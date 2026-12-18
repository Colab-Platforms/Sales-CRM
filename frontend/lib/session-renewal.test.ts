// A failed session renewal is described by what the refresh request actually got, and a failed Customer Message send never claims more than is known.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AxiosError } from "axios";
import { apiErrorMessage, classifyApiError, readRetry, renewFailureReason } from "./api-errors";
import { sendFailure } from "../components/report-automation/customer-message";

type Reply = { status: number; data?: unknown; headers?: Record<string, string> };
const err = (reply?: Reply, code = reply ? "ERR_BAD_RESPONSE" : "ERR_NETWORK", method = "post") =>
  new AxiosError("x", code, { method, url: "/auth/refresh" } as never, undefined, reply ? ({ headers: {}, ...reply } as never) : undefined);
const original = (cause: unknown, method = "post") => Object.assign(err({ status: 401, data: { message: "Invalid or expired token" } }, "ERR_BAD_REQUEST", method), { sessionRenewFailed: true, sessionRenewError: cause });

const CASES: [string, unknown, string, RegExp][] = [
  ["500", err({ status: 500, data: { message: "Something went wrong on the server." }, headers: { "x-error-category": "application", "x-request-id": "abcdef12-3456" } }), "server", /the server reported an error \(HTTP 500\).*reference abcdef12/],
  ["503 from the database", err({ status: 503, data: { message: "The system database is temporarily unavailable." }, headers: { "x-error-category": "database" } }), "database", /the system database is temporarily unavailable/],
  ["503 with the server's own message", err({ status: 503, data: { message: "Maintenance" } }), "server", /the server reported an error \(HTTP 503\)/],
  ["503 gateway page", err({ status: 503, data: "<html>" }), "gateway", /temporarily unavailable \(HTTP 503\)/],
  ["502", err({ status: 502, data: "<html>" }), "gateway", /temporarily unavailable \(HTTP 502\)/],
  ["no answer", err(), "network", /the server did not answer/],
  ["time limit", err(undefined, "ECONNABORTED"), "timeout", /took too long/],
];

describe("a session renewal that failed", () => {
  for (const [what, cause, kind, words] of CASES) {
    it(`${what}: classified as ${kind}, and says so`, () => {
      const error = original(cause);
      assert.equal(classifyApiError(error), kind);
      const message = apiErrorMessage(error);
      assert.match(message, words);
      assert.match(message, /Your sign-in could not be renewed.*You are still signed in/);
      assert.doesNotMatch(message, /Invalid or expired token/);
      if (kind !== "network") assert.doesNotMatch(message, /did not answer/, "only said when there was no answer");
    });
  }
  it("offline, and without a recorded cause", () => {
    assert.equal(classifyApiError(original(err()), false), "offline");
    assert.match(renewFailureReason(err(), false), /offline/);
    assert.equal(classifyApiError(original(undefined)), "network");
  });
  it("never retries a write, and does not retry a read when the refresh got a server or database error", () => {
    for (const [, cause] of CASES) assert.equal(readRetry(0, original(cause, "post")), false);
    assert.equal(readRetry(0, original(CASES[0]![1], "get")), false);
    assert.equal(readRetry(0, original(CASES[1]![1], "get")), false);
  });
});

describe("what a failed Customer Message send means", () => {
  const api = (status: number, code?: string, message = "m") => err({ status, data: { message, data: code ? { code } : null } });
  it("the server's two review refusals", () => {
    assert.equal(sendFailure(api(409, "TEMPLATE_CHANGED", "Preview it again."))!.kind, "template-changed");
    const used = sendFailure(api(409, "REQUEST_CHANGED", "What you changed since then was NOT sent."))!;
    assert.deepEqual([used.kind, used.title], ["request-changed", "Your changes were NOT sent"]);
    assert.match(used.message, /NOT sent/);
  });
  it("no answer, a time limit, a gateway page or a server error: the outcome is unknown, never 'not sent'", () => {
    for (const error of [err(), err(undefined, "ECONNABORTED"), api(500), api(502), api(503)]) {
      const failure = sendFailure(error)!;
      assert.equal(failure.kind, "unconfirmed");
      assert.match(failure.message, /Check Delivery status/);
      assert.doesNotMatch(`${failure.title} ${failure.message}`, /was not sent|nothing was sent/i);
    }
  });
  it("an ordinary refusal needs no extra notice", () => {
    for (const status of [400, 403, 404, 409]) assert.equal(sendFailure(api(status)), null);
  });
});
