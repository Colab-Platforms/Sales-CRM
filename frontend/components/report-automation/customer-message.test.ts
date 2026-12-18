import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { asRecipient, contactFormProblem, invalidVariables, missingFieldLabel, partitionTemplates, recipientIds, renderLocal, scheduleProblem, scheduleToIso, searchTemplates, statusCounts, summarize, toggleRecipient, valuesForFields } from "./customer-message";
import { fetchEveryPage } from "./all-templates";
import { checkVariablePlacement, parameterNameProblems } from "../../lib/whatsapp-template-placement";

describe("customer message helpers", () => {
  it("turns a chosen IST date and time into the exact instant, and rejects an incomplete one", () => {
    assert.equal(scheduleToIso("2026-12-01", "09:30"), "2026-12-01T04:00:00.000Z");
    assert.equal(scheduleToIso("", "09:30"), null);
    assert.equal(scheduleToIso("2026-12-01", ""), null);
    assert.equal(scheduleToIso("2026-13-45", "09:30"), null);
  });

  it("applies the same schedule limits as the server", () => {
    const now = new Date("2026-11-30T05:00:00Z");
    assert.match(scheduleProblem("", "", now)!, /Choose a date/);
    assert.match(scheduleProblem("2026-11-30", "10:30", now)!, /at least a minute/, "10:30 IST is 05:00 UTC = now");
    assert.equal(scheduleProblem("2026-11-30", "11:00", now), null);
    assert.match(scheduleProblem("2027-03-01", "11:00", now)!, /60 days/);
  });

  it("counts statuses for the chips and finds the first empty field", () => {
    assert.deepEqual(summarize([{ status: "SENT" }, { status: "SENT" }, { status: "FAILED" }]), [{ status: "SENT", count: 2 }, { status: "FAILED", count: 1 }]);
    const fields = [{ name: "a", label: "Alpha" }, { name: "b", label: "Beta" }];
    assert.equal(missingFieldLabel(fields, { a: "1", b: " " }), "Beta");
    assert.equal(missingFieldLabel(fields, { a: "1", b: "2" }), null);
  });

  it("renders the preview with typed values and leaves an unfilled placeholder visible", () => {
    assert.equal(renderLocal("Report for {{report_date}}: {{total_order_count}} orders today.", { report_date: "29 Nov 2026" }), "Report for 29 Nov 2026: {{total_order_count}} orders today.");
    assert.equal(renderLocal("Hi {{ a }} bye", { a: " x " }), "Hi x bye");
  });

  it("warns like the server about a variable at the start or end of a template body", () => {
    assert.deepEqual(checkVariablePlacement("{{x}} is your code today for the order.").map((i) => i.code), ["STARTS_WITH_VARIABLE"]);
    assert.deepEqual(checkVariablePlacement("Your code today for the order is {{x}}").map((i) => i.code), ["ENDS_WITH_VARIABLE"]);
    assert.deepEqual(checkVariablePlacement("Hello {{x}}, your order is ready for pickup."), []);
    assert.deepEqual(checkVariablePlacement("No variables here at all."), []);
  });
});

describe("customer message: recipients and contacts", () => {
  const lead = asRecipient("lead", { id: "1", name: "Asha", phone: "+919876500101" });
  const report = asRecipient("report", { id: "1", name: "Asha (report)", phone: "+919876500101" });
  const other = asRecipient("report", { id: "2", name: "Boss", phone: "+919876500301" });

  it("a private saved contact is sent as contactIds, only when one is selected, and still counts once per number", () => {
    const mine = asRecipient("contact", { id: "9", name: "Typed", phone: "+919876500777" });
    assert.deepEqual(recipientIds([lead, mine]), { leadIds: ["1"], reportRecipientIds: [], contactIds: ["9"] });
    assert.ok(!("contactIds" in recipientIds([lead])), "no contactIds key when none is selected");
    assert.deepEqual(toggleRecipient([mine], asRecipient("contact", { id: "10", name: "Same number", phone: "+919876500777" })), []);
  });

  it("keeps one entry per phone number and sends CRM contacts and report-list people as separate id lists", () => {
    let selected = toggleRecipient([], lead);
    selected = toggleRecipient(selected, other);
    assert.deepEqual(selected.map((s) => s.key), ["lead:1", "report:2"]);
    assert.deepEqual(recipientIds(selected), { leadIds: ["1"], reportRecipientIds: ["2"] });
    // ticking the same number from the other list removes it rather than adding a second message
    assert.deepEqual(toggleRecipient(selected, report).map((s) => s.key), ["report:2"]);
  });

  it("checks the Add Contact fields while typing", () => {
    assert.match(contactFormProblem("", "9876543210")!, /name/);
    assert.match(contactFormProblem("A", "")!, /WhatsApp number/);
    assert.match(contactFormProblem("A", "98765abc10")!, /only digits/);
    assert.match(contactFormProblem("A", "12345")!, /full number/);
    assert.equal(contactFormProblem("A", "+91 98765-43210"), null);
  });

  it("names a variable over Meta's 20-character limit", () => {
    assert.deepEqual(parameterNameProblems(["other_orders", "other_revenue", "a".repeat(20)]), []);
    assert.match(parameterNameProblems(["other_platforms_orders"])[0]!, /other_platforms_orders\}\} is 22 characters/);
  });
});

describe("customer message: template selector", () => {
  const tpl = (id: string, names: string[], extra: { language?: string; category?: string | null; sendProblem?: string | null; name?: string } = {}) => ({ id, name: extra.name ?? id, language: extra.language ?? "en", category: extra.category ?? "UTILITY", sendProblem: extra.sendProblem ?? null, fields: names.map((n, i) => ({ name: n, label: n, position: i + 1 })) });
  const good = tpl("daily_sales_report", ["report_date", "other_orders", "a".repeat(20)]);
  const noVars = tpl("plain_notice", []);
  const two = tpl("old_daily_report", ["report_date", "other_platforms_orders", "shopify_orders", "other_platforms_revenue"], { sendProblem: "too long" });
  const unflagged = tpl("long_but_unflagged", ["b".repeat(21)]);
  const serverOnly = tpl("server_says_no", ["ok_name"], { sendProblem: "The server refuses this one." });

  it("puts an approved template with valid names under available, including exactly 20 characters and no variables", () => {
    const { available, blocked } = partitionTemplates([good, noVars]);
    assert.deepEqual(available.map((t) => t.id), ["daily_sales_report", "plain_notice"]);
    assert.deepEqual(blocked, []);
  });

  it("puts a template with an over-long name under cannot-send and never under available - also when only one side says so", () => {
    const { available, blocked } = partitionTemplates([good, two, unflagged, serverOnly]);
    assert.deepEqual(available.map((t) => t.id), ["daily_sales_report"]);
    assert.deepEqual(blocked.map((t) => t.id), ["old_daily_report", "long_but_unflagged", "server_says_no"]);
  });

  it("lists every invalid variable with its length, in template order, and leaves the template untouched", () => {
    const before = JSON.stringify(two);
    assert.deepEqual(invalidVariables(two), [{ name: "other_platforms_orders", length: 22 }, { name: "other_platforms_revenue", length: 23 }]);
    assert.deepEqual(invalidVariables(good), []);
    partitionTemplates([two]);
    assert.equal(JSON.stringify(two), before, "nothing is renamed");
  });

  it("searches by name, language and category, every word matching", () => {
    const list = [tpl("order_update", [], { language: "en" }), tpl("order_update", [], { language: "hi", name: "order_update_hi" }), tpl("festive_offer", [], { category: "MARKETING" })];
    assert.equal(searchTemplates(list, "  ").length, 3);
    assert.deepEqual(searchTemplates(list, "ORDER").map((t) => t.name), ["order_update", "order_update_hi"]);
    assert.deepEqual(searchTemplates(list, "order hi").map((t) => t.name), ["order_update_hi"]);
    assert.deepEqual(searchTemplates(list, "marketing").map((t) => t.name), ["festive_offer"]);
    assert.deepEqual(searchTemplates(list, "nothing"), []);
  });
});

describe("customer message: loading every template and every variable", () => {
  const server = (total: number) => {
    const calls: number[] = [];
    const load = async (page: number, pageSize: number) => {
      calls.push(page);
      const items = Array.from({ length: total }, (_, i) => ({ id: `t${i}` })).slice((page - 1) * pageSize, page * pageSize);
      return { items, pagination: { page, pageSize, totalItems: total, totalPages: Math.ceil(total / pageSize) } };
    };
    return { load, calls };
  };

  it("reads every API page, with no cap on how many", async () => {
    for (const [total, pages] of [[0, 1], [8, 1], [100, 1], [101, 2], [250, 3], [1234, 13]] as const) {
      const s = server(total);
      assert.equal((await fetchEveryPage(s.load)).length, total, `${total} templates`);
      assert.equal(s.calls.length, pages);
    }
  });

  it("keeps a row once if it moves between pages while loading", async () => {
    const pages = [[{ id: "a" }, { id: "b" }], [{ id: "b" }, { id: "c" }]];
    const all = await fetchEveryPage(async (page) => ({ items: pages[page - 1]!, pagination: { page, pageSize: 2, totalItems: 4, totalPages: 2 } }));
    assert.deepEqual(all.map((t) => t.id), ["a", "b", "c"]);
  });

  it("splits and searches any number of templates without dropping one", () => {
    const many = Array.from({ length: 137 }, (_, i) => ({ name: `t_${i}`, language: "en", category: "UTILITY", sendProblem: null, fields: [] }));
    assert.equal(partitionTemplates(many).available.length, 137);
    assert.equal(searchTemplates(many, "").length, 137);
  });

  it("counts every status, including the ones with none", () => {
    assert.deepEqual(statusCounts([{ status: "APPROVED" }, { status: "APPROVED" }, { status: "REJECTED" }]), [{ status: "APPROVED", count: 2 }, { status: "PENDING", count: 0 }, { status: "DRAFT", count: 0 }, { status: "REJECTED", count: 1 }, { status: "DISABLED", count: 0 }]);
  });

  it("passes exactly the template's fields, all of them and in its order, whatever its length", () => {
    for (const n of [0, 1, 5, 10, 11, 25, 200]) {
      const fields = Array.from({ length: n }, (_, i) => ({ name: `f${n - i}` }));
      const typed = { ...Object.fromEntries(fields.map((f) => [f.name, `v-${f.name}`])), left_over: "old" };
      const sent = valuesForFields(fields, typed);
      assert.deepEqual(Object.keys(sent), fields.map((f) => f.name));
      assert.ok(Object.entries(sent).every(([k, v]) => v === `v-${k}`));
    }
  });
});
