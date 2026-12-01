import assert from "node:assert/strict";
import { test } from "node:test";
import { AxiosError } from "axios";
import { retryDelay, shouldRetry } from "./query-client";

test("a request with no answer is retried for a while; a real server error is not", () => {
  const noAnswer = new AxiosError("Network Error", "ERR_NETWORK");
  assert.equal(shouldRetry(0, noAnswer), true);
  assert.equal(shouldRetry(7, noAnswer), true);
  assert.equal(shouldRetry(8, noAnswer), false);
  const serverError = new AxiosError("boom", "ERR_BAD_RESPONSE", undefined, undefined, { status: 500 } as never);
  assert.equal(shouldRetry(2, serverError), true);
  assert.equal(shouldRetry(3, serverError), false);
  assert.equal(retryDelay(0), 1000);
  assert.equal(retryDelay(10), 5000);
});
