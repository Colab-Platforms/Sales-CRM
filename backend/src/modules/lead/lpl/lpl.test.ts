import assert from "node:assert/strict";
import { it } from "node:test";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express, { type ErrorRequestHandler } from "express";
import { sha256Hex, type Db } from "../../integrations/integrations.common.js";
import { validNotification } from "./lpl.google.js";
import { parseLplRows, type SheetRow } from "./lpl.rows.js";
import { changedFields } from "./lpl.reconcile.js";
import { lplEvents, saveSubmissions } from "./lpl.sync.js";
import { googleLplWebhook } from "./lpl.routes.js";
import { lplCutoff, lplWorkDay } from "./lpl.routing.js";

const header = ["Timestamp", "Name", "Shop Name", "Mobile", "WhatsApp", "Shop Kind", "State", "City", "Monthly Order Amount", "Photo Link", "GST Number", "Question"];
const entry = ["18/12/2026 12:30", "Asha K Singh", "Asha Store", "9876543210", "9123456789", "Retail", "Goa", "Panaji", "10k–20k", "Photo", "00123", "Bulk prices?"];
const row = (cells: string[]): SheetRow => ({ values: cells.map(formattedValue => ({ formattedValue })) });

it("maps reordered columns, keeps WhatsApp separate and follows the actual photo hyperlink", () => {
  const cells = row(entry.toReversed());
  cells.values![2]!.hyperlink = "https://example.com/shop";
  const result = parseLplRows([row(header.toReversed()), cells], "sheet");
  const { lead } = result.submissions[0]!;
  assert.equal(lead.firstName, "Asha");
  assert.equal(lead.lastName, "K Singh");
  assert.equal(lead.mobile, "+919876543210");
  assert.equal(lead.location, "Panaji, Goa");
  assert.equal(lead.requirement, "Bulk prices?");
  assert.deepEqual(lead.importData.lpl, {
    timestamp: entry[0], name: entry[1], shopName: entry[2], mobile: entry[3],
    whatsapp: entry[4], shopKind: entry[5], state: entry[6], city: entry[7],
    monthlyOrderAmount: entry[8], status: "", photoLink: "https://example.com/shop", gstNumber: entry[10], question: entry[11],
  });
});

const liveHeader = header.with(9, "Status");
function submission(status: string, values = entry) {
  return parseLplRows([row(liveHeader), row(values.with(9, status))], "sheet").submissions[0]!;
}

it("imports dispositions under current and older headings and preserves free text", () => {
  for (const label of ["Status", "Photo Link", "Phone Link"]) {
    const result = parseLplRows([row(header.with(9, label)), row(entry.with(9, "Not Interested"))], "sheet");
    assert.equal(result.submissions[0]!.lead.workingStatus, "NOT_INTERESTED");
  }
  assert.equal(submission("Not answering").lead.workingStatus, "RINGING");
  assert.equal(submission("Call back after some time").lead.workingStatus, "CALL_BACK");
  assert.equal(submission("Catlog send").lead.workingStatus, "CATALOG_SENT");
  assert.equal(submission("Free sample").lead.importData.lpl.status, "Free sample");
  assert.equal(submission("Free sample").lead.workingStatus, "NEW");
});

it("applies just the edited sheet fields and keeps one identity through phone changes", () => {
  const initial = submission("Busy");
  const before = initial.lead.importData.lpl;
  const edited = submission("Busy", entry.with(3, "9988776655").with(11, ""));
  assert.equal(edited.key, initial.key);
  assert.deepEqual(changedFields(before, edited, "INTERESTED"), {
    mobile: "+919988776655", normalizedMobile: "+919988776655", requirement: null,
  });
  assert.deepEqual(changedFields(before, submission("Interested"), "BUSY"), { workingStatus: "INTERESTED" });
  assert.deepEqual(changedFields(before, submission(""), "BUSY"), { workingStatus: "NEW" });
  assert.deepEqual(changedFields(before, submission(""), "INTERESTED"), {});
});

it("flags timestamp collisions instead of applying another person's edits", () => {
  const result = parseLplRows([row(header), row(entry), row(entry.with(3, "9988776655"))], "sheet");
  assert.equal(result.submissions.length, 0);
  assert.deepEqual(result.issues.map(i => i.row), [2, 3]);
});

it("rejects missing or ambiguous headers before creating leads", () => {
  assert.throws(() => parseLplRows([row(header.slice(1))], "sheet"), /Timestamp/);
  assert.throws(() => parseLplRows([row([...header, " MOBILE "])], "sheet"), /Mobile/);
});

it("retains sheet row numbers for failed rows and accepts a usable WhatsApp fallback", () => {
  const rows = [row(header), {}, row(["", "No date"]), row(["time", "No phone"]), row(["time", "", "Shop", "bad", "9876543210"])];
  const result = parseLplRows(rows, "sheet");
  assert.deepEqual(result.issues.map(issue => issue.row), [3, 4]);
  assert.equal(result.submissions[0]!.lead.firstName, "Shop");
  assert.equal(result.submissions[0]!.lead.mobile, "+919876543210");
});

it("identifies the same submission across phone formatting, date formatting, and row reordering", () => {
  const original = row(entry);
  original.values![0]!.effectiveValue = { numberValue: 46000.25 };
  original.values![3] = { formattedValue: "9.88E+09", effectiveValue: { numberValue: 9876543210 } };
  const copy = row(["new display date", "Edited name", "", "p:+91 98765 43210"]);
  copy.values![0]!.effectiveValue = { numberValue: 46000.25 };
  const next = row(["later", ...entry.slice(1)]);
  const result = parseLplRows([row(header), original, next, copy], "sheet");
  assert.equal(result.duplicates, 1);
  assert.equal(result.submissions.length, 2);
  assert.equal(result.submissions[0]!.key, parseLplRows([row(header), {}, copy], "sheet").submissions[0]!.key);
});

it("hands off at 7 PM India time, when Yash's shift ends", () => {
  // 19:00 IST is 13:30 UTC.
  assert.equal(lplCutoff(new Date("2026-12-31T13:29:59.999Z")).toISOString(), "2026-12-30T13:30:00.000Z");
  assert.equal(lplCutoff(new Date("2026-12-31T13:30:00.000Z")).toISOString(), "2026-12-31T13:30:00.000Z");
  // Just after midnight IST (18:30 UTC) the cutoff is still the previous evening.
  assert.equal(lplCutoff(new Date("2026-12-31T18:30:00.000Z")).toISOString(), "2026-12-31T13:30:00.000Z");
});

it("treats leads arriving after 7 PM India time as the next work day", () => {
  assert.equal(lplWorkDay(new Date("2026-12-31T13:29:59.999Z")).toISOString(), "2026-12-31T00:00:00.000Z");
  assert.equal(lplWorkDay(new Date("2026-12-31T13:30:00.000Z")).toISOString(), "2027-01-01T00:00:00.000Z");
  // 00:30 IST on 1 Jan is 19:00 UTC on 31 Dec: a new IST day, same work day.
  assert.equal(lplWorkDay(new Date("2026-12-31T19:00:00.000Z")).toISOString(), "2027-01-01T00:00:00.000Z");
});

/** The pieces of a transaction saveSubmissions writes to, with the segment lookup backed by an in-memory table. */
function fakeTx(claimed = new Set<string>()) {
  const created: { id: string; workingStatus: string; assignedManagerId: string }[] = [];
  const activities: { leadId: string; type: string }[] = [];
  const assignments: { leadId: string; userId: string }[] = [];
  const memberships: { leadId: string; segmentId: string }[] = [];
  const segments: { id: string; name: string; nameKey: string }[] = [];
  const tx = {
    webhookEvent: {
      createManyAndReturn({ data, skipDuplicates }: { data: { externalEventId: string }[]; skipDuplicates: boolean }) {
        assert.ok(skipDuplicates);
        return data.filter(({ externalEventId }) => {
          if (claimed.has(externalEventId)) return false;
          claimed.add(externalEventId);
          return true;
        });
      },
    },
    user: { findMany: () => [
      { id: "manager", role: "MANAGER", username: process.env.LPL_MANAGER_USERNAME || "manager", name: "Aditya Tarkar" },
      { id: "yash", role: "SALESPERSON", username: process.env.LPL_YASH_USERNAME || "agent", name: "Yash", groupMemberships: [] },
    ] },
    lead: { createMany: ({ data }: { data: typeof created }) => created.push(...data), updateMany: () => {} },
    leadAssignment: { createMany: ({ data }: { data: typeof assignments }) => assignments.push(...data), updateMany: () => {} },
    activity: { createMany: ({ data }: { data: typeof activities }) => activities.push(...data) },
    segment: {
      findUnique: ({ where }: { where: { nameKey: string } }) => segments.find(s => s.nameKey === where.nameKey) ?? null,
      createMany({ data, skipDuplicates }: { data: { name: string; nameKey: string }[]; skipDuplicates: boolean }) {
        assert.ok(skipDuplicates);
        const fresh = data.filter(s => !segments.some(existing => existing.nameKey === s.nameKey));
        segments.push(...fresh.map(s => ({ ...s, id: "segment-" + s.nameKey })));
        return { count: fresh.length };
      },
    },
    leadSegment: {
      createMany({ data, skipDuplicates }: { data: typeof memberships; skipDuplicates: boolean }) {
        assert.ok(skipDuplicates);
        const fresh = data.filter(m => !memberships.some(e => e.leadId === m.leadId && e.segmentId === m.segmentId));
        memberships.push(...fresh);
        return { count: fresh.length };
      },
    },
  } as unknown as Db;
  return { tx, created, activities, assignments, memberships, segments };
}

it("writes leads and assignments only for receipts won by this transaction, even on replay", async () => {
  const { submissions } = parseLplRows([row(header), ...Array.from({ length: 1000 }, (_, i) => row([String(i), ...entry.slice(1)]))], "sheet");
  const { tx, created, activities, assignments } = fakeTx(new Set([submissions[0]!.key]));
  assert.equal(await saveSubmissions(tx, "source", submissions), 999);
  assert.equal(await saveSubmissions(tx, "source", submissions), 0);
  assert.ok(created.every(lead => lead.assignedManagerId === "manager"));
  assert.ok(assignments.every(a => a.userId === "yash"));
  const ids = created.map(lead => lead.id);
  assert.deepEqual(ids, assignments.map(a => a.leadId));
  for (const type of ["LEAD_CREATED", "ASSIGNMENT"]) {
    assert.deepEqual(ids, activities.filter(a => a.type === type).map(a => a.leadId));
  }
});

// Sheet submissions are distributor enquiries, so the Leads page's "Distributors" campaign segment filter has to list them
// beside the distributors imported from Excel.
it("puts every lead it creates in the Distributors campaign segment", async () => {
  const { submissions } = parseLplRows([row(header), row(entry), row(["later", ...entry.slice(1)])], "sheet");
  const { tx, created, memberships, segments } = fakeTx();
  assert.equal(await saveSubmissions(tx, "source", submissions), 2);
  assert.deepEqual(segments.map(s => s.name), ["Distributors"]);
  assert.deepEqual(memberships.map(m => m.leadId), created.map(lead => lead.id));
  assert.ok(memberships.every(m => m.segmentId === segments[0]!.id));
});

it("reuses the Distributors segment an admin already created instead of making a second one", async () => {
  const { submissions } = parseLplRows([row(header), row(entry)], "sheet");
  const { tx, memberships, segments } = fakeTx();
  segments.push({ id: "existing", name: "Distributors", nameKey: "distributors" });
  assert.equal(await saveSubmissions(tx, "source", submissions), 1);
  assert.equal(segments.length, 1);
  assert.deepEqual(memberships.map(m => m.segmentId), ["existing"]);
});

it("requires a current Drive channel, file resource and matching secret", () => {
  const watch = { id: "channel", resourceId: "file", tokenHash: sha256Hex("secret"), address: "https://example.com", expires: Date.now() + 60000 };
  assert.ok(validNotification(watch, "channel", "file", "secret"));
  assert.ok(!validNotification(watch, "channel", "other", "secret"));
  assert.ok(!validNotification(watch, "channel", "file", "wrong"));
  assert.ok(!validNotification(watch, "other", "file", "secret"));
  assert.ok(!validNotification({ ...watch, expires: 0 }, "channel", "file", "secret"));
});

it("protects LPL operations and pushes refreshes to an authenticated admin", { timeout: 10000 }, async t => {
  process.env.JWT_SECRET = "lpl-test-only";
  process.env.LPL_SYNC_ENABLED = "true";
  process.env.DISABLE_BACKGROUND_JOBS = "false";
  const { default: leadRoutes } = await import("../lead.routes.js");
  const { setUserStatusLookup } = await import("@/middlewares/auth.js");
  const { signToken } = await import("@/lib/jwt.js");
  setUserStatusLookup(async () => "ACTIVE");
  const app = express();
  app.post("/webhook", googleLplWebhook);
  app.use("/lead", leadRoutes);
  const handleError: ErrorRequestHandler = (error, _req, res, _next) => res.sendStatus(error.statusCode ?? 500);
  app.use(handleError);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    setUserStatusLookup(null);
  });
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const headers = (role: "ADMIN" | "MANAGER") => ({
    Authorization: "Bearer " + signToken({ sub: "test", username: "test", role }),
  });
  assert.equal((await fetch(base + "/webhook", { method: "POST" })).status, 403);
  assert.equal((await fetch(base + "/lead/lpl")).status, 401);
  assert.equal((await fetch(base + "/lead/lpl/sync", { method: "POST", headers: headers("MANAGER") })).status, 403);
  assert.equal((await fetch(base + "/lead/lpl/events", { headers: headers("MANAGER") })).status, 403);
  const response = await fetch(base + "/lead/lpl/events", { headers: headers("ADMIN") });
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const reader = response.body!.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  assert.match(await read(), /"refresh":true/);
  lplEvents.emit("refresh");
  assert.match(await read(), /"refresh":true/);
  await reader.cancel();
});
