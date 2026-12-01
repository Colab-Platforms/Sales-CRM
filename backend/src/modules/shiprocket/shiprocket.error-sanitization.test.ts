// What a Shiprocket failure may say to a user: what is returned, and what is saved on the order / shipment and read back later.
// No database, Shopify or Shiprocket. Every "secret" here is invented.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Response } from "express";
import { ApiError } from "@/utils/apiError.js";
import { markDatabaseError } from "../../utils/errorOrigin.js";
import { sendResponse } from "../../utils/responseUtils.js";
import { logReason, ProviderHttpError, userReason } from "../integrations/integrations.common.js";
import { ShiprocketConfigError } from "./shiprocket.config.js";
import { syncOrderToShiprocket } from "./shiprocket.auto-sync.js";
import { readShiprocketSync } from "./shiprocket.sync-record.js";
import ShiprocketShipmentsService, { providerFailure } from "./shiprocket.shipments.service.js";
import { ADMIN, CONFIG, DIMS, ENV, ORDER, fakeDb, fakeShiprocket } from "./shiprocket.testutil.js";

const FALLBACK = "FALLBACK";
// Each is something that must never reach a user, with a marker that proves whether it did.
const INTERNAL: [string, () => Error, RegExp][] = [
  ["a Prisma missing column", () => new Error("Invalid `prisma.order.findFirst()` invocation:\nThe column `orders.secret_col` does not exist in the current database."), /secret_col|prisma/i],
  ["a connection string with a password", () => new Error("could not connect to postgresql://crm:hunter2pw@ep-fake.neon.tech/neondb"), /hunter2pw|neon\.tech|postgresql/i],
  ["a TypeError", () => new TypeError("Cannot read properties of undefined (reading 'shipmentRowInternal')"), /shipmentRowInternal|Cannot read/i],
  ["a bare socket error naming a host", () => new Error("connect ECONNREFUSED 10.1.2.3:5432"), /10\.1\.2\.3|ECONNREFUSED/i],
  // matches NO pattern: only the "unrecognised errors say nothing" rule stops this one
  ["an unknown message no pattern knows", () => new Error("vault-key rotation failed for tenant zeta-internal"), /zeta-internal|vault-key/i],
  ["a recognised class carrying database evidence", () => markDatabaseError(new ApiError("pool shard-7-internal exhausted", 500)), /shard-7-internal/i],
  ["a provider reply carrying its own stack trace", () => new ProviderHttpError("SHIPROCKET", 422, "Error: boom at handler (/var/www/app/ship.js:10:2)", false), /\/var\/www|handler \(/i],
];

const BUSINESS: [string, () => Error, string][] = [
  ["Shiprocket's own refusal", () => new ProviderHttpError("SHIPROCKET", 422, "Wrong Pickup location entered", false), "Wrong Pickup location entered"],
  ["the application's own message", () => new ApiError("This order already has an active Shiprocket shipment", 409), "This order already has an active Shiprocket shipment"],
  ["a configuration message", () => new ShiprocketConfigError("Shiprocket is not enabled (SHIPROCKET_ENABLED is not true)"), "Shiprocket is not enabled (SHIPROCKET_ENABLED is not true)"],
  ["a timeout", () => new ProviderHttpError("SHIPROCKET", null, "The provider did not respond in time", true), "The provider did not respond in time"],
];

describe("userReason / logReason", () => {
  for (const [what, make, secret] of INTERNAL) it(`hides ${what}`, () => assert.doesNotMatch(userReason(make(), FALLBACK), secret));
  for (const [what, make, text] of BUSINESS) it(`keeps ${what}`, () => assert.equal(userReason(make(), FALLBACK), text));
  it("a thrown non-error says only the fallback", () => assert.equal(userReason("raw string with zeta-internal", FALLBACK), FALLBACK));
  it("the log keeps the cause but not the credentials", () => {
    const logged = logReason(new Error("connect failed for postgresql://crm:hunter2pw@ep-fake.neon.tech/neondb"));
    assert.match(logged, /connect failed/);
    assert.doesNotMatch(logged, /hunter2pw/);
  });
});

describe("providerFailure (couriers, AWB, pickup, label, tracking, creation)", () => {
  it("keeps Shiprocket's reason for a refusal the user can act on", () => {
    const failure = providerFailure(new ProviderHttpError("SHIPROCKET", 422, "Wrong Pickup location entered", false), "create the shipment");
    assert.deepEqual([failure.statusCode, failure.message], [400, "Shiprocket could not create the shipment: Wrong Pickup location entered"]);
  });
  it("keeps the try-again message when Shiprocket cannot be reached", () => {
    assert.equal(providerFailure(new ProviderHttpError("SHIPROCKET", null, "Could not reach the provider", true), "assign an AWB").message, "Shiprocket could not be reached to assign an AWB. Try again in a moment.");
  });
  for (const [what, make, secret] of INTERNAL) {
    it(`never carries ${what}`, () => {
      const failure = providerFailure(make(), "list couriers");
      assert.doesNotMatch(failure.message, secret);
      assert.match(failure.message, /^Shiprocket /);
    });
  }
});

describe("creating a shipment", () => {
  for (const [what, make, secret] of INTERNAL) {
    it(`${what}: neither the answer nor the saved shipment carries it`, async () => {
      const db = fakeDb();
      const sr = fakeShiprocket();
      sr.api.createOrder = async () => { throw make(); };
      const service = new ShiprocketShipmentsService(db.runner as never, { config: () => CONFIG, client: () => sr.api });
      await assert.rejects(service.createShipment(ADMIN, ORDER.id, DIMS, { system: true }), (error: Error) => {
        assert.doesNotMatch(error.message, secret);
        return true;
      });
      assert.doesNotMatch(JSON.stringify(db.shipments), secret);
    });
  }
});

describe("automatic submission: the returned reason and the one saved on the order", () => {
  const run = (thrown: () => unknown) => {
    const db = fakeDb();
    const service = { createShipment: async () => { throw thrown(); } };
    return { db, outcome: syncOrderToShiprocket({ db: db.tx as never, service: service as never, env: ENV }, ORDER.id, ADMIN, "ORDER_CREATED") };
  };
  for (const [what, make, secret] of INTERNAL) {
    it(`hides ${what}`, async () => {
      const { db, outcome } = run(make);
      const result = await outcome;
      assert.equal(result.status, "FAILED");
      assert.doesNotMatch(JSON.stringify([result, db.order.metadata]), secret);
      assert.ok(readShiprocketSync(db.order.metadata)!.error, "a reason is still recorded");
    });
  }
  it("keeps a business message, returned and saved", async () => {
    const message = "This order can not be shipped yet - missing: 10-digit phone number";
    const { db, outcome } = run(() => new ApiError(message, 400));
    assert.equal((await outcome).reason, message);
    assert.equal(readShiprocketSync(db.order.metadata)!.error, message);
  });
  it("hides a failure before anything is submitted (reading the order)", async () => {
    const db = { order: { findUnique: async () => { throw new Error("vault-key rotation failed for tenant zeta-internal"); } } };
    const result = await syncOrderToShiprocket({ db: db as never, service: {} as never, env: ENV }, ORDER.id, ADMIN, "RETRY");
    assert.equal(result.status, "FAILED");
    assert.doesNotMatch(result.reason!, /zeta-internal/);
  });
});

describe("cancellation: the returned reason and the one saved on the order", () => {
  /** One live shipment, and a record of every cancellation patch written to the order. */
  function cancellationWorld(cancelClient: () => never | object, config = () => CONFIG) {
    const saved: string[] = [];
    const tx = {
      $executeRaw: async (_sql: TemplateStringsArray, ...values: unknown[]) => { saved.push(...values.map(String)); return 1; },
      order: { findUnique: async () => ({ metadata: {}, shipments: [{ id: "s1", status: "CREATED", providerStatus: "NEW", providerOrderId: "SR-1", externalId: "SRS-1", trackingNumber: null }] }) },
    };
    const service = new ShiprocketShipmentsService({ $transaction: async (cb: (t: never) => Promise<unknown>) => cb(tx as never) } as never, { config, cancelClient: cancelClient as never });
    return { saved, service };
  }
  for (const [what, make, secret] of INTERNAL) {
    it(`${what}: hidden when Shiprocket's cancel step throws it`, async () => {
      const { saved, service } = cancellationWorld(() => ({ cancelOrders: async () => { throw make(); }, cancelAwbs: async () => ({ raw: "" }), getOrderStatus: async () => "NEW" }));
      const result = await service.cancelForOrder("order-1");
      assert.equal(result.status, "FAILED");
      assert.doesNotMatch(JSON.stringify([result.reason, saved]), secret);
    });
    it(`${what}: hidden when the client cannot be built`, async () => {
      const { saved, service } = cancellationWorld(() => { throw make(); });
      const result = await service.cancelForOrder("order-1");
      assert.doesNotMatch(JSON.stringify([result.reason, saved]), secret);
    });
    it(`${what}: hidden when the cancellation itself breaks`, async () => {
      const service = new ShiprocketShipmentsService({ $transaction: async () => { throw make(); } } as never);
      const result = await service.cancelForOrder("order-1");
      assert.equal(result.status, "FAILED");
      assert.doesNotMatch(result.reason!, secret);
    });
  }
  it("keeps Shiprocket's refusal, with the step that failed", async () => {
    const { service } = cancellationWorld(() => ({ cancelOrders: async () => { throw new ProviderHttpError("SHIPROCKET", 422, "Order cannot be cancelled after manifest", false); }, cancelAwbs: async () => ({ raw: "" }), getOrderStatus: async () => "NEW" }));
    assert.equal((await service.cancelForOrder("order-1")).reason, "Shiprocket did not cancel the order: Order cannot be cancelled after manifest");
  });
  it("keeps the configuration message", async () => {
    const { service } = cancellationWorld(() => ({}), () => { throw new ShiprocketConfigError("Shiprocket is not enabled (SHIPROCKET_ENABLED is not true)"); });
    assert.equal((await service.cancelForOrder("order-1")).reason, "Shiprocket is not enabled (SHIPROCKET_ENABLED is not true)");
  });
});

describe("the last line of defence covers errorMessage fields", () => {
  const send = (data: unknown) => {
    let body: unknown;
    const res = { locals: {}, setHeader() {}, status() { return this; }, json(value: unknown) { body = value; return this; } } as unknown as Response;
    sendResponse(res, true, data, "OK", 200);
    return JSON.stringify(body);
  };
  it("replaces internal text stored in errorMessage / error_message / lastErrorMessage", () => {
    const sent = send({ jobs: [{ errorMessage: "connect ECONNREFUSED 10.1.2.3:5432" }, { error_message: "relation \"secret_table\" does not exist" }, { lastErrorMessage: "postgresql://crm:hunter2pw@db/x" }] });
    assert.doesNotMatch(sent, /10\.1\.2\.3|secret_table|hunter2pw/);
  });
  it("leaves an ordinary errorMessage and other data alone", () => {
    const sent = send({ errorMessage: "The export could not be queued. Please retry.", message: "Hello", note: "connect ECONNREFUSED is only text here" });
    assert.match(sent, /could not be queued/);
    assert.match(sent, /only text here/);
  });
});
