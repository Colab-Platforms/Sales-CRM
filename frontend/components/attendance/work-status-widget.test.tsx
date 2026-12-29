// Who gets the clock in / break / clock out control in the header, and what it shows.
// Run with: ../backend/node_modules/.bin/tsx --test components/attendance/work-status-widget.test.tsx
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { attendanceKeys } from "@/lib/api-client/queries/attendance.queries";
import type { Role } from "@/lib/api-client/types/auth.types";
import { useAuthStore } from "@/stores/auth-store";
import { ShiftTimer, WorkStatusMenu } from "./work-status-widget";

// A server render reads the store's INITIAL state, so the signed-in user is put on that object.
const initial = useAuthStore.getInitialState();
after(() => {
  initial.user = null;
});

const summary = {
  shiftElapsedMs: 3_600_000, shiftRemainingMs: 28_800_000, shiftOverrunMs: 0, teaMs: 0, lunchMs: 0, bioMs: 0, breakTotalMs: 0, breakRemainingMs: 3_600_000,
  breakOverageMs: 0, huddleMs: 0, callingMs: 0, idleMs: 0, productiveMs: 3_600_000, productiveTargetMs: 28_800_000, targetMet: false,
};
const now = new Date().toISOString();
const openShift = { id: "s1", startedAt: now, endedAt: null, status: "TEA_BREAK", statusSince: now, summary };

function header(role: Role, session: typeof openShift | null): string {
  initial.user = { id: "u1", name: "U", username: "u", role } as never;
  const client = new QueryClient();
  client.setQueryData(attendanceKeys.me(), { session, serverTime: now });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <WorkStatusMenu />
      <ShiftTimer variant="center" />
    </QueryClientProvider>,
  );
}

describe("header shift control", () => {
  for (const role of ["SALESPERSON", "MANAGER", "ADMIN"] as const) {
    it(`${role}: Clock in before the shift, the status menu and timer during it`, () => {
      assert.match(header(role, null), /Clock in/);
      const during = header(role, openShift);
      assert.match(during, /Tea break/);
      assert.match(during, /shift left/);
      assert.doesNotMatch(during, /Clock in/);
    });
  }

  for (const role of ["HR", "RECRUITER"] as const) {
    it(`${role}: nothing`, () => {
      assert.equal(header(role, null), "");
      assert.equal(header(role, openShift), "");
    });
  }
});
