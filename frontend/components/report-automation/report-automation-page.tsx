"use client";

import { useState } from "react";
import { useAuthStore } from "@/stores/auth-store";
import { isDemoUser } from "@/lib/demo";
import { cn } from "@/lib/utils";
import { ReportAutomationView } from "./report-automation-view";
import { CustomerMessageSection } from "./customer-message-section";

type Section = "daily" | "customer";

/** The WhatsApp Report Automation page: the existing daily report, plus the Customer Message section. The demo has no Meta account, so it keeps the daily report only. */
export function ReportAutomationPage() {
  const demo = useAuthStore((s) => isDemoUser(s.user));
  const role = useAuthStore((s) => s.user?.role);
  const allowed = role === "ADMIN" || role === "MANAGER";
  const [section, setSection] = useState<Section>("daily");
  const tabs: { id: Section; label: string }[] = [{ id: "daily", label: "Daily report" }, { id: "customer", label: "Customer Message" }];
  // No tabs for anyone else: the daily report view says who the page is for. (The API refuses them whatever the page shows.)
  if (demo || !allowed) return <ReportAutomationView />;
  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="Report automation sections" className="flex gap-1 border-b">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={section === t.id} onClick={() => setSection(t.id)} data-testid={`tab-${t.id}`}
            className={cn("-mb-px border-b-2 px-4 py-2 text-sm font-medium transition-colors", section === t.id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
            {t.label}
          </button>
        ))}
      </div>
      {section === "daily" ? <ReportAutomationView /> : <CustomerMessageSection />}
    </div>
  );
}
