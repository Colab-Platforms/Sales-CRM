// What an AI Adoption login may reach. An allow-list: anything not named here, including any module added later, is refused.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
process.env.JWT_SECRET ??= "workspace-access-test-secret";
const { isAllowedForAiAdoption } = await import("./workspace.access.js");

const allowed: [string, string][] = [
  ["GET", "/dashboard"], ["HEAD", "/dashboard"], ["GET", "/dashboard/"],
  ["POST", "/lead/leads/import/file"], ["GET", "/lead/leads"], ["POST", "/lead/leads/bulk/assign-plan"], ["DELETE", "/lead/leads/1"],
  ["GET", "/segments"], ["POST", "/segments"], ["DELETE", "/admin/users/1"], ["GET", "/admin/groups"], ["GET", "/manager/groups"], ["GET", "/manager/groups/1"], ["GET", "/manager/salespersons/mine"], ["GET", "/audit"], ["GET", "/tasks/follow-ups"], ["PATCH", "/tasks/1/complete"],
  ["GET", "/calling/leads/1/calls"], ["GET", "/calling/call-outcomes"], ["GET", "/integrations/sources"],
  ["GET", "/whatsapp/status"], ["GET", "/whatsapp/conversations"], ["GET", "/whatsapp/conversations/pending-counts"], ["GET", "/whatsapp/conversations/1/customer"], ["POST", "/whatsapp/conversations/1/messages"], ["POST", "/whatsapp/conversations/1/archive"],
  ["POST", "/whatsapp/lead-bulk/jobs"], ["GET", "/whatsapp/lead-bulk/jobs/1/recipients"], ["POST", "/whatsapp/campaigns"], ["POST", "/whatsapp/campaigns/1/launch"],
  ["POST", "/whatsapp/templates/sync"], ["POST", "/whatsapp/messages/template"], ["GET", "/whatsapp/messages/1/media"], ["GET", "/whatsapp/customers/1/status"],
  ["GET", "/customers"], ["GET", "/customers/1/timeline"], ["GET", "/customers/1/deactivation-impact"], ["POST", "/customers/1/deactivate"],
];
const refused: [string, string][] = [
  ["GET", "/orders"], ["GET", "/orders/live"], ["GET", "/orders-dashboard"], ["POST", "/customers"], ["GET", "/customers/live"], ["GET", "/customers/1"], ["GET", "/customers/1/audit"], ["GET", "/customers/live/timeline/x"], ["GET", "/products"], ["GET", "/coupons"], ["GET", "/discounts"], ["GET", "/offers/active"],
  ["POST", "/payments/1/link"], ["GET", "/shipments"], ["GET", "/delivery/pincode"], ["GET", "/abandonments"], ["GET", "/fastrr-recovery"], ["GET", "/recruitment/jobs"], ["GET", "/refund-requests"],
  ["GET", "/manager/analytics"], ["GET", "/manager/analytics/segment"], ["GET", "/manager/analytics/orders.csv"], ["GET", "/manager/analytics/salespersons/1"],
  ["GET", "/attendance/me"], ["GET", "/report-automation"], ["GET", "/tickets/open-count"], ["GET", "/performance-matrix"], ["GET", "/incentives"],
  ["POST", "/lead/lpl/sync"], ["GET", "/lead/lpl"],
  ["POST", "/calling/leads/1/click-to-call"], ["GET", "/calling/virtual-numbers"], ["GET", "/calling/calls/1/transcript-stream"],
  ["POST", "/integrations/sources"], ["PATCH", "/integrations/sources/1"], ["GET", "/integrations/status"], ["GET", "/integrations/shopify/crm-order-sync"],
  ["GET", "/whatsapp/cloud-config"], ["DELETE", "/whatsapp/cloud-config"], ["GET", "/whatsapp/automations"], ["PATCH", "/whatsapp/automations/X"], ["POST", "/whatsapp/orders/1/confirm"], ["GET", "/whatsapp/orders/1/draft"],
  ["GET", "/whatsapp/catalog/search"], ["GET", "/whatsapp/distributors/conversations"], ["POST", "/whatsapp/send"], ["POST", "/whatsapp/test/order-confirmation"], ["POST", "/whatsapp/conversations/1/ai-mode"],
  ["GET", "/a-new-module"], ["GET", "/"], ["GET", "/dashboardx"], ["GET", "//orders"], ["POST", "/dashboard"], ["DELETE", "/audit"], ["GET", "/lead/leads/../lpl"],
];

describe("the AI Adoption allow-list", () => {
  for (const [method, path] of allowed) it(`allows ${method} ${path}`, () => assert.equal(isAllowedForAiAdoption(method, path), true));
  for (const [method, path] of refused) it(`refuses ${method} ${path}`, () => assert.equal(isAllowedForAiAdoption(method, path), false));
});
