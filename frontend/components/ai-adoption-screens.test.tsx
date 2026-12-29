// Run with: ../backend/node_modules/.bin/tsx --test components/ai-adoption-screens.test.tsx
// What the AI Adoption side must not show: features that belong to the main CRM only (the server refuses their requests). Each case also checks that the main CRM still shows it.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { AppSidebar } from "./app-sidebar";
import { SiteHeader } from "./site-header";
import { AdminDashboardView } from "./dashboard/admin-dashboard";
import { ClickToCallButton } from "./leads/calling";
import { CallHistoryButton } from "./leads/lead-table";
import { LeadDetailView } from "./leads/lead-detail-view";
import { SidebarProvider } from "./ui/sidebar";
import { WhatsAppCampaignCreateView } from "./whatsapp/campaigns/whatsapp-campaign-create-view";
import { ConversationContextPanel } from "./whatsapp/inbox/conversation-context-panel";
import { WhatsAppInboxView } from "./whatsapp/inbox/whatsapp-inbox-view";
import { attendanceKeys } from "@/lib/api-client/queries/attendance.queries";
import { WhatsAppTemplatesView } from "./whatsapp/templates/whatsapp-templates-view";
import { leadDetailQueryOptions } from "@/lib/api-client/queries/lead.queries";
import { conversationCustomerQueryOptions, conversationDetailQueryOptions } from "@/lib/api-client/queries/whatsapp-conversation.queries";
import type { CurrentUser } from "@/lib/api-client/types/auth.types";
import { useAuthStore } from "@/stores/auth-store";

const main: CurrentUser = { id: "1", name: "Test Admin", username: "admin", role: "ADMIN", status: "ACTIVE" };
const ai: CurrentUser = { ...main, workspace: "ai_adoption" };
const initial = useAuthStore.getInitialState(); // what a server render reads
afterEach(() => void Object.assign(initial, { user: null }));

const lead = { id: "lead-1", leadNumber: "L-1", firstName: "Asha", lastName: null, mobile: "9811111111", email: null, location: null, workingStatus: "NEW", priority: "MEDIUM", owner: null, assignedManager: null, source: null, group: null, segments: [], tasks: [], customerClass: null, requirement: null, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" };
const customer = { profile: { leadId: "lead-1", leadNumber: "L-1", name: "Asha", mobile: "9811111111", email: null, source: null, owner: null, workingStatus: "NEW", priority: "MEDIUM", createdAt: "2026-12-01T00:00:00Z" }, orders: [], nextBestAction: { action: "NONE", priority: "LOW", reason: "-", explanation: "-", factors: [] } };
const conversation = { leadId: "lead-1", mode: "HUMAN", assignedTo: { id: "1", name: "Test Admin" }, orderState: "DISCOVERY" };

function shown(user: CurrentUser, node: ReactNode): string {
  Object.assign(initial, { user });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(attendanceKeys.me(), { session: null, serverTime: new Date().toISOString() });
  client.setQueryData(leadDetailQueryOptions("lead-1").queryKey, lead as never);
  client.setQueryData(conversationCustomerQueryOptions("lead-1").queryKey, customer as never);
  client.setQueryData(conversationDetailQueryOptions("lead-1").queryKey, conversation as never);
  const html = renderToStaticMarkup(
    <AppRouterContext.Provider value={{ push() {}, replace() {}, back() {}, forward() {}, refresh() {}, prefetch() {} } as never}>
      <PathnameContext.Provider value="/dashboard/whatsapp">
        <SearchParamsContext.Provider value={new URLSearchParams() as never}>
          <QueryClientProvider client={client}><SidebarProvider>{node}</SidebarProvider></QueryClientProvider>
        </SearchParamsContext.Provider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>,
  );
  return html.replace(/aria-label="([^"]*)"[^>]*>/g, "> $1 ").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
}
const none = () => {};
const panel = <ConversationContextPanel leadId="lead-1" canSendWhatsApp onSendWhatsApp={none} onCreateOrder={none} isArchived={false} onDeleteChat={none} onDeleteCustomer={none} />;
const dashboard = <AdminDashboardView data={{ role: "ADMIN", totalLeads: 0, totalGroups: 0, unassignedLeads: 0, statusCounts: {}, usersByRole: [] } as never} />;

const CASES: [string, (user: CurrentUser) => ReactNode, { hidden: RegExp[]; kept: RegExp[] }][] = [
  ["sidebar", (user) => <AppSidebar user={user} />, { hidden: [/Lead workspace/, /Orders/, /Shiprocket/, /Support Tickets/], kept: [/Leads/, /Segments/, /Audit Trail/] }],
  ["dashboard", () => dashboard, { hidden: [/Sales Incentives/], kept: [/Total Leads/, /Users by role/] }],
  ["lead page", () => <LeadDetailView leadId="lead-1" />, { hidden: [/Create Order/, /Customer 360/, /Calls & Feedback/, /Call Asha/], kept: [/Send WhatsApp/, /Open Chat/, /Edit Lead/, /Activity Timeline/, /Assignment Trail/] }],
  ["chat side panel", () => panel, { hidden: [/Create Order/, /Return to AI/, /Conversation Mode/, /Next Best Action/i], kept: [/Add Contact/, /Send WhatsApp/, /Delete Chat/, /Delete Customer/, /Test Admin/] }],
  ["templates", () => <WhatsAppTemplatesView />, { hidden: [/Sync from provider/], kept: [/Sync Meta templates/] }],
  ["new campaign", () => <WhatsAppCampaignCreateView />, { hidden: [/order history/, /payment status/, /shipment status/, /AI Agent/, /action priority/, /Filter by segment/], kept: [/Search customers/, /From/, /Preview audience/] }],
  ["Inbox tabs", () => <WhatsAppInboxView />, { hidden: [/Lead Distributors/], kept: [/Inbox/, /Archived/, /New Chat/] }],
];

describe("AI Adoption screens", () => {
  for (const [name, node, { hidden, kept }] of CASES) {
    it(`${name}: main-only features are gone, the rest stays`, () => {
      const before = shown(main, node(main));
      const after = shown(ai, node(ai));
      for (const word of [...hidden, ...kept]) assert.match(before, word, `main CRM: ${word}`);
      for (const word of hidden) assert.doesNotMatch(after, word, `AI Adoption: ${word}`);
      for (const word of kept) assert.match(after, word, `AI Adoption: ${word}`);
    });
  }

  it("says which side it is under the CRM's name", () => {
    assert.match(shown(ai, <AppSidebar user={ai} />), /Avance Sales CRM AI Adoption/);
  });

  it("has no call buttons and no shift timer", () => {
    const parts = <><ClickToCallButton lead={lead} /><CallHistoryButton lead={lead as never} /></>;
    assert.match(shown(main, parts), /Call Asha.*Call history/);
    assert.equal(shown(ai, parts).trim(), "");
    assert.match(shown(main, <SiteHeader />), /Clock in/i);
    assert.doesNotMatch(shown(ai, <SiteHeader />), /Clock in/i);
  });
});
