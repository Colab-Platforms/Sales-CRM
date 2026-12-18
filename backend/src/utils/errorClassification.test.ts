// Regression tests: an error is a "database" failure only with evidence of its source, and internal text never reaches a user - in error answers, in per-item results, or in stored status text.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyDatabaseError, classifyDatabaseMessage } from "./databaseErrors.js";
import { databaseErrorsOfThisRequest, isDatabaseSourced, markDatabaseError, tagDatabaseErrors, withErrorOrigin } from "./errorOrigin.js";
import { containsInternalDetail, INTERNAL_ERROR_MESSAGE, INTERNAL_ITEM_MESSAGE, INTERNAL_REQUEST_MESSAGE, publicMessage, sanitizePayload, userFacingReason } from "./publicErrors.js";
import { sendResponse } from "./responseUtils.js";
import { errorHandler, SERVER_ERROR_MESSAGE } from "../middlewares/errorHandler.js";
import { ApiError } from "./apiError.js";

const response = () => {
  const out = { status: 0, body: undefined as any, headers: {} as Record<string, string> };
  const res = { locals: {} as Record<string, unknown>, headersSent: false, setHeader: (k: string, v: string) => void (out.headers[k] = v), status(s: number) { out.status = s; return this; }, json: (b: unknown) => void (out.body = b) };
  return { out, res: res as never };
};
const quietly = <T>(work: () => T): T => {
  const saved = [console.error, console.warn];
  console.error = console.warn = () => {};
  try {
    return work();
  } finally {
    [console.error, console.warn] = saved as [typeof console.error, typeof console.warn];
  }
};
const answer = (message: string, status = 500, data: unknown = null, success = false) => quietly(() => {
  const { out, res } = response();
  sendResponse(res, success, data, message, status);
  return out;
});
const handled = (error: unknown) => quietly(() => {
  const { out, res } = response();
  errorHandler(error, { method: "POST", originalUrl: "/api/x" } as never, res, () => {});
  return out;
});

// the very errors an outside provider produces
const EXTERNAL = ["connect ETIMEDOUT 203.0.113.9:443", "read ECONNRESET", "connect ECONNREFUSED 203.0.113.9:443", "Shiprocket: connection closed before a reply", "getaddrinfo ENOTFOUND api.example.com", "fetch failed", "Too many connections to the courier", "You exceeded your quota for this API key", "socket hang up"];

describe("external network failures are never reported as database failures", () => {
  it("by message, by code and through both response paths", () => {
    for (const message of EXTERNAL) {
      const error = Object.assign(new Error(message), { code: /E[A-Z]{4,}/.exec(message)?.[0] });
      assert.equal(classifyDatabaseError(error), null, message);
      assert.equal(classifyDatabaseMessage(message), null, message);
      for (const out of [answer(message), handled(error)]) {
        assert.equal(out.status, 500, message);
        assert.notEqual(out.headers["X-Error-Category"], "database", message);
        assert.doesNotMatch(out.body.message, /database/i, message);
        assert.ok(!out.body.message.includes("203.0.113.9"), message);
      }
    }
  });
  it("a provider failure during a request whose database also logged nothing stays an application error", () => {
    withErrorOrigin(() => assert.equal(answer("connect ETIMEDOUT 203.0.113.9:443").status, 500));
  });
});

describe("database failures are recognised by their source", () => {
  const driverFailure = () => new (class ErrorEvent { message = "connect ECONNREFUSED 127.0.0.1:5545"; })();

  it("the Neon driver's bare ErrorEvent, once marked by the database layer, is the safe 503 on both paths", () => {
    withErrorOrigin(() => {
      const error = markDatabaseError(driverFailure());
      assert.equal(classifyDatabaseError(error)?.kind, "unavailable");
      for (const out of [handled(error), answer((error as { message: string }).message), answer(`Could not load the list: ${(error as { message: string }).message}`)]) {
        assert.deepEqual([out.status, out.headers["X-Error-Category"]], [503, "database"]);
        assert.doesNotMatch(JSON.stringify(out.body), /127\.0\.0\.1|ECONNREFUSED/);
      }
    });
  });
  it("the memory of one request never labels another", () => {
    withErrorOrigin(() => void markDatabaseError(driverFailure()));
    withErrorOrigin(() => {
      assert.equal(databaseErrorsOfThisRequest().length, 0);
      assert.equal(answer("connect ECONNREFUSED 127.0.0.1:5545").status, 500);
    });
  });
  it("the adapter wrapper marks every failure of the connection, of a transaction and of its commit", async () => {
    const failing = () => Promise.reject(new Error("read ECONNRESET"));
    const factory = tagDatabaseErrors({ provider: "postgres", connect: async () => ({ queryRaw: failing, startTransaction: async () => ({ queryRaw: failing, commit: failing, rollback: async () => {} }) }) });
    const connection = await factory.connect();
    const transaction = await connection.startTransaction();
    for (const call of [() => connection.queryRaw(), () => transaction.queryRaw(), () => transaction.commit()]) {
      await assert.rejects(call, (error) => isDatabaseSourced(error) && classifyDatabaseError(error)?.kind === "unavailable");
    }
    await assert.rejects(() => tagDatabaseErrors({ connect: failing }).connect(), (error) => isDatabaseSourced(error));
    assert.equal(factory.provider, "postgres");
  });
  it("Prisma and Postgres codes and wording that only the database produces", () => {
    for (const code of ["P1001", "P1002", "P1017", "53300", "53000"]) assert.ok(classifyDatabaseError({ code, message: "m" }), code);
    for (const message of ["Can't reach database server at host:5432", "Transaction API error: A query cannot be executed on an expired transaction.", "Your account or project has exceeded the compute time quota.", "Connection terminated unexpectedly"]) {
      assert.equal(answer(message).status, 503, message);
    }
  });
  it("a database BUG (missing column, missing table, constraint, bad query) is not 'temporarily unavailable' and says nothing about itself", () => {
    for (const [code, originalCode, text] of [["P2010", "42703", "Raw query failed. Code: `42703`. Message: `column \"secret_column\" does not exist`"], ["P2022", "42703", "The column `leads.secret_column` does not exist in the current database."], ["P2010", "42P01", "relation \"secret_table\" does not exist"], ["P2002", "23505", "Unique constraint failed on the fields: (`username`)"]]) {
      const error = Object.assign(new Error(text), { name: "PrismaClientKnownRequestError", code, clientVersion: "7.10.0", meta: { driverAdapterError: { cause: { originalCode } } } });
      assert.equal(classifyDatabaseError(error), null, text);
      for (const out of [answer(text), handled(error)]) {
        assert.deepEqual([out.status, out.body.data], [500, null], text);
        assert.doesNotMatch(JSON.stringify(out.body), /secret_|column|relation|username|42703|Prisma/i, text);
      }
    }
  });
});

const LEAKS = [
  "column leads.secret_column does not exist",
  "column \"secret\" of relation \"leads\" does not exist",
  "Invalid `prisma.lead.findMany()` invocation:",
  "boom\n    at Object.<anonymous> (/app/src/modules/lead/lead.service.ts:12:3)",
  "Error opening C:\\Users\\someone\\app\\file.ts",
  "could not connect to postgresql://admin:hunter2@ep-x.neon.tech/neondb",
  "proxy http://user:pa55word@10.0.0.1:8080 refused",
  "Authorization: Bearer abc123def456ghi789",
  "token EAAGm0PX4ZCpsBAKZB1234567890abcdef rejected",
  "jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.sflKxwRJSMeKKF2QT4",
  "GET https://graph.example.com/x?access_token=abcdef123456",
  "{\"password\":\"hunter2\"}",
  "TypeError: Cannot read properties of undefined (reading 'id')",
  "connect ECONNREFUSED 10.0.0.5:5432",
];
const FINE = ["Select at least one recipient.", "Password must be at least 8 characters.", "This template is DRAFT, not approved by Meta, so it cannot be sent.", "Shiprocket rejected the address: pincode not serviceable", "Meta Cloud API rejected the template message (HTTP 400): (#132000) Number of parameters does not match", "Customer asked to cancel. Refund to be done at home/office.", "Order not found", "Invalid or expired token", "The column Phone is missing from your file"];

describe("internal text never reaches a user", () => {
  it("unknown internal errors with a 500 get the plain message, whatever they say", () => {
    for (const message of [...LEAKS, "some entirely unforeseen internal state 42"]) {
      const out = answer(message);
      assert.ok(out.status === 500 || out.status === 503, message);
      assert.ok(!out.body.message.includes(message), message);
      const thrown = handled(new Error(message));
      assert.ok(!thrown.body.message.includes(message), message);
    }
  });
  it("with any other status, text carrying internals is replaced and ordinary messages are untouched", () => {
    for (const message of LEAKS) {
      for (const status of [400, 404, 409, 502, 503]) assert.equal(answer(message, status).body.message, status >= 500 ? INTERNAL_ERROR_MESSAGE : INTERNAL_REQUEST_MESSAGE, message);
      assert.ok(containsInternalDetail(message), message);
    }
    for (const message of FINE) assert.equal(answer(message, 400).body.message, message, message);
  });
  it("an ApiError that wrapped raw text is still not shown; a declared public 500 is", () => {
    assert.ok(!JSON.stringify(handled(new ApiError("column x_y does not exist", 500)).body).includes("x_y"));
    assert.equal(handled(new ApiError("some wrapped internal words", 500)).body.message, SERVER_ERROR_MESSAGE);
    const text = publicMessage("The saved contacts list could not be created.");
    assert.equal(handled(new ApiError(text, 500)).body.message, text);
    assert.equal(answer(text).body.message, text);
    assert.equal(answer(publicMessage("declared but leaks postgresql://u:p@h/db")).body.message, INTERNAL_ERROR_MESSAGE);
  });
});

describe("per-item failures inside successful answers", () => {
  it("userFacingReason keeps only recognised application / provider errors", () => {
    class ShopifyApiError extends Error {}
    class WhatsAppSendError extends Error {}
    assert.equal(userFacingReason(new ApiError("Lead has no mobile number", 400), "f"), "Lead has no mobile number");
    assert.equal(userFacingReason(new ShopifyApiError("Shopify rejected the tag"), "f"), "Shopify rejected the tag");
    assert.equal(userFacingReason(new WhatsAppSendError("Meta refused the number"), "f"), "Meta refused the number");
    for (const error of [new Error("db down"), new TypeError("x is undefined"), "a string", null, Object.assign(new Error("m"), { name: "PrismaClientKnownRequestError" }), markDatabaseError(new ShopifyApiError("marked")), new ShopifyApiError("column a_b does not exist")]) {
      assert.equal(userFacingReason(error, "fallback"), "fallback");
    }
  });
  it("a successful bulk answer has its leaking error fields replaced, at any depth, and nothing else changed", () => {
    const created = new Date("2026-01-02T03:04:05Z");
    const data = { created: 2, rows: [{ id: 1, status: "failed", reason: "connect ECONNREFUSED 10.0.0.5:5432", at: created }, { id: 2, reason: "No WhatsApp number" }], lastError: "relation \"x\" does not exist", failures: ["Order not found", "postgres://u:p@h/db refused"], sync: { error: { message: "TypeError: nope" } }, note: "see /home/office", shopify: { warnings: ["Prisma: Invalid `prisma.order.update()` invocation"] } };
    const out = answer("Done", 200, data, true).body.data;
    assert.equal(out.rows[0].reason, INTERNAL_ITEM_MESSAGE);
    assert.equal(out.rows[0].at, created);
    assert.equal(out.rows[1], data.rows[1]);
    assert.equal(out.lastError, INTERNAL_ITEM_MESSAGE);
    assert.deepEqual(out.failures, ["Order not found", INTERNAL_ITEM_MESSAGE]);
    assert.equal(out.sync.error.message, INTERNAL_ITEM_MESSAGE);
    assert.equal(out.shopify.warnings[0], INTERNAL_ITEM_MESSAGE);
    assert.equal(out.note, "see /home/office", "ordinary fields are never rewritten");
    assert.doesNotMatch(JSON.stringify(out), /ECONNREFUSED|postgres|relation|TypeError|prisma/i);
  });
  it("returns the same object when nothing needs changing, including class instances", () => {
    class Money { constructor(readonly value: string) {} toJSON() { return this.value; } }
    const data = { total: new Money("10.00"), items: [{ reason: "Out of stock" }], buffer: Buffer.from("x") };
    assert.equal(sanitizePayload(data), data);
  });
});
