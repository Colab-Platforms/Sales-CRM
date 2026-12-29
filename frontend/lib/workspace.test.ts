// Run with: ../backend/node_modules/.bin/tsx --test lib/workspace.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { QueryClient } from "@tanstack/react-query";
import { NAV_BY_ROLE } from "../components/app-sidebar";
import { customerDetailHref } from "../components/orders/orders-table";
import { startSession } from "../hooks/useAuth";
import { useAuthStore } from "../stores/auth-store";
import type { CurrentUser } from "./api-client/types/auth.types";
import { canOpenInWorkspace, isAiAdoptionUser, navForWorkspace } from "./workspace";

const main: CurrentUser = { id: "1", name: "Main", username: "main_admin", role: "ADMIN", status: "ACTIVE" };
const ai: CurrentUser = { ...main, id: "2", workspace: "ai_adoption" };

describe("AI Adoption menu and pages", () => {
  it("knows the side from the signed-in user", () => {
    assert.deepEqual([ai, main, null, undefined].map(isAiAdoptionUser), [true, false, false, false]);
  });

  it("shows exactly the pages that side has, and no empty heading", () => {
    const sections = navForWorkspace(ai, NAV_BY_ROLE.ADMIN);
    const links = sections.flatMap((s) => s.items.flatMap((i) => (i.children ? i.children.map((c) => c.href) : [i.href])));
    assert.deepEqual(links, [
      "/dashboard", "/dashboard/reports", "/dashboard/users", "/dashboard/groups", "/dashboard/leads", "/dashboard/segments",
      "/dashboard/whatsapp", "/dashboard/whatsapp/templates", "/dashboard/whatsapp/campaigns", "/dashboard/audit",
    ]);
    for (const section of sections) assert.ok(section.items.length > 0, section.label);
  });

  it("opens those pages and their sub-pages only", () => {
    for (const path of ["/dashboard", "/dashboard/leads/123", "/dashboard/profile", "/dashboard/whatsapp", "/dashboard/whatsapp/campaigns/new"]) assert.equal(canOpenInWorkspace(ai, path), true, path);
    for (const path of ["/dashboard/orders", "/dashboard/customers/1", "/dashboard/whatsapp/cloud-config", "/dashboard/whatsapp/automations", "/admin/sales-incentives", "/dashboard/leads-other", "/dashboard/anything-new"]) assert.equal(canOpenInWorkspace(ai, path), false, path);
  });

  it("changes nothing for the main CRM", () => {
    assert.equal(navForWorkspace(main, NAV_BY_ROLE.ADMIN), NAV_BY_ROLE.ADMIN);
    for (const path of ["/dashboard/orders", "/admin/sales-incentives", "/dashboard/anything-new"]) assert.equal(canOpenInWorkspace(main, path), true, path);
  });
});

describe("switching between the two sides in one browser", () => {
  it("drops everything loaded for the previous user, and links to a customer follow the new one", () => {
    const queryClient = new QueryClient();
    startSession(queryClient, { accessToken: "a", user: main });
    queryClient.setQueryData(["leads"], ["a main lead"]);
    assert.equal(customerDetailHref("7"), "/dashboard/customers/7");

    startSession(queryClient, { accessToken: "b", user: ai });
    assert.equal(queryClient.getQueryData(["leads"]), undefined);
    assert.equal(useAuthStore.getState().user?.id, "2");
    assert.equal(customerDetailHref("7"), "/dashboard/leads/7"); // that side has no Customer 360 page
  });
});
