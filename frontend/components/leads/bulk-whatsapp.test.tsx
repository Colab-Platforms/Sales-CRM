// Frontend tests for the bulk WhatsApp template send and the Lead Distributors tab.
// Run with: ../backend/node_modules/.bin/tsx --test components/leads/bulk-whatsapp.test.tsx
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { LeadSelectionToolbar } from "./lead-selection-toolbar";
import { CLASS_LABELS, MARKETING_LIMIT_LABEL, processedShare, progressLines } from "./bulk-whatsapp-dialog";
import { bulkMessageFilterOf, idFilterOf } from "@/lib/lead-filter";
import { INBOX_VIEWS } from "@/components/whatsapp/inbox/whatsapp-inbox-view";
import { ConversationListItem } from "@/components/whatsapp/inbox/conversation-list-item";
import type { DistributorConversationSummary } from "@/lib/api-client/types/whatsapp-lead-bulk.types";

const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("the bulk action", () => {
  it("shows 'Send WhatsApp Template' in the selection toolbar only when the page offers it", () => {
    const base = { count: 3, onClear: () => {} };
    assert.match(text(renderToStaticMarkup(<LeadSelectionToolbar {...base} onSendWhatsApp={() => {}} />)), /Send WhatsApp Template/);
    assert.doesNotMatch(text(renderToStaticMarkup(<LeadSelectionToolbar {...base} />)), /Send WhatsApp Template/);
  });

  it("keeps the existing bulk actions next to it", () => {
    const html = text(renderToStaticMarkup(<LeadSelectionToolbar count={2} onClear={() => {}} onAssignManager={() => {}} onAssignSalesperson={() => {}} onSendWhatsApp={() => {}} />));
    assert.match(html, /Assign Manager/);
    assert.match(html, /Assign Salesperson/);
    assert.match(html, /Send WhatsApp Template/);
  });
});

describe("selecting everything that matches the filters", () => {
  const filters = { segmentId: "seg-1", workingStatus: "RINGING" as const, aiAgent: "ONLY" as const, aiAgentIntent: "INTERESTED" as const, search: "  " , name: "" };
  it("a bulk MESSAGE carries every list filter, AI Agent filters included (the id filter used for assigning drops them)", () => {
    const f = bulkMessageFilterOf(filters)!;
    assert.equal(f.segmentId, "seg-1");
    assert.equal(f.workingStatus, "RINGING");
    assert.equal(f.aiAgent, "ONLY");
    assert.equal(f.aiAgentIntent, "INTERESTED");
    assert.ok(!("name" in f), "empty filters are not sent");
    const assignFilter = idFilterOf(filters) as Record<string, string>;
    assert.ok(!("aiAgent" in assignFilter), "documents why the message filter is a separate, complete one");
  });
  it("AI Adoption may message every lead without a filter; active filters still count", () => {
    assert.deepEqual(bulkMessageFilterOf({}, true), {});
    assert.deepEqual(bulkMessageFilterOf({ name: "", segmentId: "seg-1" }, true), { segmentId: "seg-1" });
  });
  it("no active filter means no filter-wide selection", () => {
    assert.equal(bulkMessageFilterOf({}), null);
    assert.equal(bulkMessageFilterOf({ name: "" }), null);
  });
});

describe("progress", () => {
  const counts = { total: 100, pending: 40, submitted: 30, delivered: 20, read: 5, failed: 3, skipped: 2 };
  it("keeps 'submitted to Meta' separate from delivered and read", () => {
    const lines = Object.fromEntries(progressLines(counts).map((l) => [l.label, l.value]));
    assert.equal(lines["Submitted to Meta"], 30);
    assert.equal(lines["Delivered"], 20);
    assert.equal(lines["Read"], 5);
    assert.equal(lines["Failed"], 3);
    assert.equal(lines["Skipped"], 2);
    assert.equal(lines["Pending"], 40);
  });
  it("percentage processed is everything no longer pending", () => {
    assert.equal(processedShare(counts), 60);
    assert.equal(processedShare({ ...counts, total: 0, pending: 0 }), 0);
  });
  it("every exclusion has a plain label", () => {
    for (const k of ["MISSING_VARIABLE", "INVALID_PHONE", "OPTED_OUT", "DUPLICATE_PHONE", "RECENTLY_SENT", "MARKETING_LIMITED"] as const) assert.ok(CLASS_LABELS[k].length > 3);
  });
  it("Meta's marketing limit (131049) gets its own clear status line, only when there are such messages", () => {
    assert.equal(MARKETING_LIMIT_LABEL, "Not delivered \u2013 Meta marketing limit");
    assert.ok(!progressLines(counts).some((l) => l.label === MARKETING_LIMIT_LABEL));
    const line = progressLines({ ...counts, marketingLimited: 2 }).find((l) => l.label === MARKETING_LIMIT_LABEL);
    assert.equal(line?.value, 2);
  });
});

describe("WhatsApp tabs and the Lead Distributors list", () => {
  it("adds Lead Distributors as a third tab and keeps Inbox and Archived first", () => {
    assert.deepEqual(INBOX_VIEWS.map((v) => v.label), ["Inbox", "Archived", "Lead Distributors"]);
  });

  const conversation: DistributorConversationSummary = {
    leadId: "lead-1",
    leadNumber: "LD-1001",
    name: "Yash Mhaske",
    mobile: "+919876543210",
    lastMessage: { id: "m1", direction: "INBOUND", messageType: "TEXT", status: "RECEIVED", body: "Haan, call kijiye", templateName: null, at: new Date().toISOString() },
    awaitingReply: true,
    mode: "HUMAN",
    assignedTo: null,
    orderState: "DISCOVERY",
    unreadCount: 2,
    archived: false,
    distributorSince: new Date().toISOString(),
    assignedManager: { id: "m", name: "Meera Manager" },
    salesperson: { id: "s", name: "Tara Telecaller" },
    segments: ["Distributors"],
  };
  it("shows name, phone, lead id, segment, manager, salesperson, last message and unread", () => {
    const html = renderToStaticMarkup(<ConversationListItem conversation={conversation} selected={false} onSelect={() => {}} distributor={conversation} />);
    const t = text(html);
    for (const part of ["Yash Mhaske", "+919876543210", "LD-1001", "Distributors", "Manager: Meera Manager", "Salesperson: Tara Telecaller", "Haan, call kijiye"]) assert.ok(t.includes(part), part);
    assert.match(html, /href="\/dashboard\/leads\/lead-1"/, "links to the CRM lead");
    assert.match(html, /2 unread/);
  });
  it("the normal Inbox row is unchanged (no distributor details)", () => {
    const t = text(renderToStaticMarkup(<ConversationListItem conversation={conversation} selected={false} onSelect={() => {}} />));
    assert.ok(!t.includes("Manager:") && !t.includes("LD-1001"));
  });
});
