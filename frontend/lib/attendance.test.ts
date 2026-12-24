// Run with: ../backend/node_modules/.bin/tsx --test lib/attendance.test.ts
import { it } from "node:test";
import assert from "node:assert/strict";
import { hasShift } from "./attendance";

it("salespersons, managers and admins clock in; HR, recruiters and a signed-out visitor do not", () => {
  for (const role of ["SALESPERSON", "MANAGER", "ADMIN"] as const) assert.equal(hasShift(role), true, role);
  for (const role of ["HR", "RECRUITER", undefined] as const) assert.equal(hasShift(role), false, String(role));
});
