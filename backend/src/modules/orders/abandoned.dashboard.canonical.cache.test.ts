import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cachedDuplicateCheckoutIds } from "./abandoned.dashboard.canonical.js";

// "full" = the whole-window read; "changes" = the small "which leads changed?" question.
const fakeDb = () => {
  const calls = { full: 0, changes: 0 };
  return { calls, db: { $queryRaw: async (query: { sql: string }) => { calls[query.sql.includes("updated_at") ? "changes" : "full"] += 1; return []; } } as never };
};
const range = { start: new Date("2026-10-01T00:00:00Z") };

describe("cached duplicate ids for the Abandoned Leads list", () => {
  it("reads everything once per 10 minutes, only asks for changes in between, and never shares between database clients", async () => {
    const a = fakeDb();
    let t = 1_000_000;
    await cachedDuplicateCheckoutIds(a.db, range, () => t);
    await cachedDuplicateCheckoutIds(a.db, range, () => t + 9 * 60_000);
    assert.deepEqual(a.calls, { full: 1, changes: 1 });
    await cachedDuplicateCheckoutIds(a.db, range, () => (t += 11 * 60_000));
    assert.deepEqual(a.calls, { full: 2, changes: 1 });
    const b = fakeDb();
    await cachedDuplicateCheckoutIds(b.db, range, () => t);
    assert.equal(b.calls.full, 1, "another client has its own cache");
  });
  it("a different window start (exact, not rounded to the hour) is a different entry", async () => {
    const a = fakeDb();
    await cachedDuplicateCheckoutIds(a.db, range, () => 1);
    await cachedDuplicateCheckoutIds(a.db, { start: new Date("2026-10-15T00:00:00Z") }, () => 1);
    await cachedDuplicateCheckoutIds(a.db, { start: new Date(range.start.getTime() + 60_000) }, () => 1); // one minute later, same hour: still its own entry
    assert.equal(a.calls.full, 3);
  });
});
