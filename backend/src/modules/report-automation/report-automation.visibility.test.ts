// Which figures a report may carry, by the role of its owner. No database: the two dashboard services are replaced by recorders, so nothing is read from Shopify or anywhere else.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Role } from "../../../generated/prisma/enums.js";
import AbandonedDashboardService from "../orders/abandoned.dashboard.service.js";
import LiveWebsiteDashboardService from "../orders/orders.dashboard.live.service.js";
import { loadTemplateMetrics } from "./report-automation.template-metrics.load.js";
import { buildStructuredValues, SHOPIFY_SUMMARY_VARIABLES, STRUCTURED_TEMPLATE_VARIABLES, type TemplateMetrics } from "./report-automation.template-metrics.js";
import { COMPANY_FIGURES_ADMIN_ONLY, COMPANY_WIDE_VALUES, figuresFor, metricsFor, selectedStatusFor, templateListsFor, valuesFor } from "./report-automation.visibility.js";

const FULL: TemplateMetrics = {
  website: { totalOrders: 78, totalRevenue: 48372, codOrders: 3, prepaidOrders: 74, otherOrders: 1 },
  abandoned: { totalLeads: 442, ordersConverted: 32, revenue: 20793, codOrders: 24, prepaidOrders: 8 },
  shopify: { totalOrders: 120, websiteOrders: 78, telecallerOrders: 42, telecallerSuccessfulOrders: 40, totalRevenue: 90123.45 },
};
const NOT_ADMIN = [Role.MANAGER, Role.SALESPERSON, Role.HR, Role.RECRUITER];

describe("company-wide figures are an Admin's only", () => {
  it("every template value is either the owner's own (date, abandoned checkouts) or listed as company-wide - none is unclassified", () => {
    const all = new Set<string>([...STRUCTURED_TEMPLATE_VARIABLES, "web_other_orders", ...SHOPIFY_SUMMARY_VARIABLES, ...Object.keys(buildStructuredValues("d", FULL))]);
    const own = [...all].filter((k) => !(COMPANY_WIDE_VALUES as readonly string[]).includes(k)).sort();
    assert.deepEqual(own, ["aband_cod_orders", "aband_orders_conv", "aband_prepaid_orders", "aband_revenue", "aband_total_leads", "report_date"]);
  });

  it("an Admin's values and figures are unchanged", () => {
    const values = buildStructuredValues("18 Nov 2026", FULL);
    assert.equal(valuesFor(Role.ADMIN, values), values);
    assert.equal(metricsFor(Role.ADMIN, FULL), FULL);
    assert.equal(figuresFor(Role.ADMIN, FULL), FULL);
  });

  for (const role of NOT_ADMIN) {
    it(`${role}: store-wide values become N/A and their raw numbers are removed; team values stay; the input is not changed`, () => {
      const values = buildStructuredValues("18 Nov 2026", FULL);
      const copy = { ...values };
      const hidden = valuesFor(role, values);
      for (const key of COMPANY_WIDE_VALUES) assert.equal(hidden[key], "N/A", key);
      assert.deepEqual([hidden.report_date, hidden.aband_total_leads, hidden.aband_revenue], ["18 Nov 2026", "442", "20,793"]);
      assert.deepEqual(values, copy);
      assert.deepEqual(metricsFor(role, FULL), { website: null, shopify: null, abandoned: FULL.abandoned });
      assert.deepEqual(figuresFor(role, { ...FULL, somethingNew: { orders: 9 } }), { website: null, shopify: null, abandoned: FULL.abandoned });
      assert.doesNotMatch(JSON.stringify([hidden, figuresFor(role, FULL)]), /48372|48,372|90123|90,123|\b120\b|\b78\b/);
    });
  }

  it("the Shopify Orders Summary moves out of a Manager's usable templates, with the reason", () => {
    const row = (name: string) => ({ name, language: "en", provider: "META", status: "APPROVED" });
    const stored = [{ ...row("daily_team_report"), variables: ["report_text"] }, { ...row("daily_team_report_summary"), variables: [...SHOPIFY_SUMMARY_VARIABLES] }];
    const lists = { usable: [row("daily_team_report"), row("daily_team_report_summary")], unusable: [] as (ReturnType<typeof row> & { reason: string })[] };
    const manager = templateListsFor(Role.MANAGER, lists, stored);
    assert.deepEqual(manager.usable.map((t) => t.name), ["daily_team_report"]);
    assert.deepEqual(manager.unusable.map((t) => [t.name, t.reason]), [["daily_team_report_summary", COMPANY_FIGURES_ADMIN_ONLY]]);
    assert.equal(templateListsFor(Role.ADMIN, lists, stored), lists);
    const selected = { name: "daily_team_report_summary", language: "en", usable: true, reason: null, sends: "SHOPIFY_SUMMARY" as const };
    assert.equal(selectedStatusFor(Role.MANAGER, selected)!.usable, false);
    assert.equal(selectedStatusFor(Role.ADMIN, selected), selected);
    assert.equal(selectedStatusFor(Role.MANAGER, { ...selected, sends: "REPORT_TEXT" })!.usable, true);
  });
});

describe("the figure loader does not even READ store-wide data for a Manager", () => {
  async function readsFor(role: Role) {
    const calls: string[] = [];
    const web = LiveWebsiteDashboardService.prototype.overview;
    const aband = AbandonedDashboardService.prototype.overview;
    LiveWebsiteDashboardService.prototype.overview = (async () => {
      calls.push("shopify");
      return { summary: { totalOrders: 78, totalValue: 48372, cod: 3, prepaid: 74, otherPayment: 1 }, live: { shopifyOrders: 120, websiteOrders: 78, telecallerExcluded: 42, telecallerSuccessful: 40, shopifyNetRevenue: 90123.45 } };
    }) as never;
    AbandonedDashboardService.prototype.overview = (async (user: { id: string; role: Role }) => {
      calls.push(`abandoned:${user.id}:${user.role}`);
      return { summary: { detected: 5, conversion: { converted: 1, revenue: 100, cod: { count: 1 }, prepaid: { count: 0 } } } };
    }) as never;
    try {
      return { calls, metrics: await loadTemplateMetrics({ id: "owner-1", role }, { from: "2026-11-18", to: "2026-11-18" }) };
    } finally {
      LiveWebsiteDashboardService.prototype.overview = web;
      AbandonedDashboardService.prototype.overview = aband;
    }
  }

  it("Manager: only the abandoned checkouts are read, as that Manager", async () => {
    const { calls, metrics } = await readsFor(Role.MANAGER);
    assert.deepEqual(calls, ["abandoned:owner-1:MANAGER"]);
    assert.deepEqual([metrics.website, metrics.shopify, metrics.abandoned?.totalLeads], [null, null, 5]);
  });

  it("Admin: both are read, as before", async () => {
    const { calls, metrics } = await readsFor(Role.ADMIN);
    assert.deepEqual(calls.sort(), ["abandoned:owner-1:ADMIN", "shopify"]);
    assert.deepEqual([metrics.website?.totalOrders, metrics.shopify?.totalOrders], [78, 120]);
  });
});
