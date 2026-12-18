import assert from "node:assert/strict";
import { test } from "node:test";
import { tallyDelivery } from "./incentives.delivery.js";

test("delivery is counted by state; cancelled and refunded orders are not sales", () => {
  const o = (status: string, mode: string | null, day: string) => ({ number: `#${day}`, customer: "A", cents: 10000, status, mode, day }) as never;
  const t = tallyDelivery([o("DELIVERED", "PREPAID", "2026-11-01"), o("DELIVERED", "COD", "2026-11-01"), o("RETURNED", "COD", "2026-11-02"), o("SHIPPED", "PREPAID", "2026-11-02"), o("OUT_FOR_DELIVERY", null, "2026-11-03"), o("CONFIRMED", "COD", "2026-11-03"), o("CANCELLED", "COD", "2026-11-03"), o("REFUNDED", "PREPAID", "2026-11-03")]);
  assert.deepEqual(t, { total: 6, delivered: 2, returned: 1, inTransit: 2, notDispatched: 1, prepaid: 2, byDay: { "2026-11-01": 2, "2026-11-02": 2, "2026-11-03": 2 }, rows: t.rows });
  assert.equal(t.rows.length, 6);
  assert.equal(t.rows[0]!.date, "2026-11-03"); // newest first
  assert.equal(t.rows[0]!.total, 100);
  assert.deepEqual(tallyDelivery([]), { total: 0, delivered: 0, returned: 0, inTransit: 0, notDispatched: 0, prepaid: 0, byDay: {}, rows: [] });
});
