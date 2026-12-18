import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dueChecker, isQuietTime } from "./jobInterval.js";

const ist = (time: string) => Date.parse(`2026-12-08T${time}+05:30`);

describe("jobInterval", () => {
  it("knows quiet hours across midnight, and 'off' disables them", () => {
    assert.equal(isQuietTime(ist("23:00:00"), "22-7"), true);
    assert.equal(isQuietTime(ist("06:59:00"), "22-7"), true);
    assert.equal(isQuietTime(ist("07:00:00"), "22-7"), false);
    assert.equal(isQuietTime(ist("23:00:00"), "off"), false);
  });

  const count = (from: string, minutes: number, normalMs: number, busy = false) => {
    const start = ist(from);
    const due = dueChecker(normalMs, () => busy, start, "22-7");
    let runs = 0;
    for (let t = start + Math.min(normalMs, 60_000); t <= start + minutes * 60_000; t += Math.min(normalMs, 60_000)) if (due(t)) runs++;
    return runs;
  };

  it("keeps the normal pace by day", () => {
    assert.equal(count("10:00:00", 10, 30_000), 20);
    assert.equal(count("10:00:00", 60, 15 * 60_000), 4);
  });

  it("runs once per quarter hour at night, unless busy", () => {
    assert.equal(count("23:00:10", 60, 30_000), 4);
    assert.equal(count("23:00:10", 60, 60_000), 4);
    assert.equal(count("23:00:10", 10, 60_000, true), 10);
  });

  it("does not speed up a job that is slower than the quiet slot", () => {
    assert.equal(count("23:00:00", 180, 60 * 60_000), 3);
  });
});
