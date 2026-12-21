// A call CallerDesk refuses ("Agent on break/Inactive. Call not allowed") must answer with that reason (not a 500), keep the FAILED call in the history, and leave the history and outcome saving working.
// An inactive user cannot start a call but still reads the history. Uses the global client: runs ONLY on the isolated database (guarded launcher) and removes everything it creates.
import { after, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../../lib/prisma.js";
import { CallStatus, Role, UserStatus } from "../../../generated/prisma/enums.js";

process.env.CALLERDESK_API_KEY = "test-key";
process.env.CALLERDESK_BASE_URL = "https://callerdesk.invalid"; // fetch is mocked; the launcher blanks provider settings
const { default: CallingService } = await import("./calling.service.js");

const uid = () => randomUUID().slice(0, 8);
const made = { users: [] as string[], leads: [] as string[], numbers: [] as string[], outcomes: [] as string[] };
before(async () => {
  const [{ db }] = await prisma.$queryRawUnsafe<{ db: string }[]>("select current_database()::text as db");
  if (db !== "crm_iso") throw new Error(`GUARD: these tests only run against crm_iso (got ${db})`);
});
after(async () => {
  mock.restoreAll();
  await prisma.activity.deleteMany({ where: { leadId: { in: made.leads } } });
  await prisma.task.deleteMany({ where: { leadId: { in: made.leads } } });
  await prisma.call.deleteMany({ where: { leadId: { in: made.leads } } });
  await prisma.lead.deleteMany({ where: { id: { in: made.leads } } });
  await prisma.callOutcome.deleteMany({ where: { id: { in: made.outcomes } } });
  await prisma.virtualNumber.deleteMany({ where: { id: { in: made.numbers } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

async function world(status: UserStatus) {
  const tele = await prisma.user.create({ data: { name: "Tele", username: `tele-${uid()}`, role: Role.SALESPERSON, phone: "9876511111", status } });
  const lead = await prisma.lead.create({ data: { leadNumber: `L-${uid()}`, firstName: "Asha", mobile: "9876500000", normalizedMobile: "+919876500000", ownerId: tele.id } });
  const vn = await prisma.virtualNumber.create({ data: { number: `99${Date.now().toString().slice(-8)}${uid().slice(0, 2)}`.slice(0, 20), provider: "callerdesk" } });
  made.users.push(tele.id);
  made.leads.push(lead.id);
  made.numbers.push(vn.id);
  return { tele, lead, vn, as: { id: tele.id, role: Role.SALESPERSON, username: tele.username } as never };
}

describe("CallerDesk refuses the call", () => {
  it("answers 409 with the provider's reason, keeps the FAILED call visible, and its outcome can still be saved", async () => {
    const w = await world(UserStatus.ACTIVE);
    const svc = new CallingService();
    mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ type: "error", message: "Agent on break/Inactive. Call not allowed" }), { status: 200 }));
    await assert.rejects(() => svc.initiateCall(w.as, w.lead.id, w.vn.id), (e: Error & { statusCode?: number }) => e.statusCode === 409 && /Agent on break\/Inactive/.test(e.message));
    mock.restoreAll();

    const calls = await svc.listCallsForLead(w.as, w.lead.id);
    assert.equal(calls.length, 1, "the failed attempt stays in the history");
    assert.equal(calls[0]!.status, CallStatus.FAILED);
    assert.match(calls[0]!.notes ?? "", /Agent on break\/Inactive/);

    const outcome = await prisma.callOutcome.create({ data: { code: `NOT_REACHED_${uid()}`, name: "Not reached", category: "NOT_INTERESTED" } });
    made.outcomes.push(outcome.id);
    const saved = await svc.submitCallOutcome(w.as, calls[0]!.id, { outcomeId: outcome.id, notes: "agent was on break" });
    assert.equal(saved?.outcome?.id, outcome.id);
  });
});

describe("an inactive user", () => {
  it("cannot start a call (403, no call row), but still reads the call history and saves an outcome", async () => {
    const w = await world(UserStatus.INACTIVE);
    const svc = new CallingService();
    const fetchSpy = mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
    await assert.rejects(() => svc.initiateCall(w.as, w.lead.id, w.vn.id), (e: Error & { statusCode?: number }) => e.statusCode === 403);
    assert.equal(fetchSpy.mock.callCount(), 0, "the provider is never contacted");
    mock.restoreAll();
    assert.equal(await prisma.call.count({ where: { leadId: w.lead.id } }), 0);

    const old = await prisma.call.create({ data: { leadId: w.lead.id, agentId: w.tele.id, provider: "test", direction: "OUTBOUND", status: CallStatus.COMPLETED, customerNumber: "+919876500000" } });
    assert.equal((await svc.listCallsForLead(w.as, w.lead.id)).length, 1, "existing history stays readable");
    const outcome = await prisma.callOutcome.create({ data: { code: `INT_${uid()}`, name: "Interested", category: "INTERESTED" } });
    made.outcomes.push(outcome.id);
    assert.equal((await svc.submitCallOutcome(w.as, old.id, { outcomeId: outcome.id }))?.outcome?.id, outcome.id);
  });
});
