"use client";

import type { ReactNode } from "react";
import { ShieldAlert } from "lucide-react";
import { useAuthStore } from "@/stores/auth-store";
import { Card, CardContent } from "@/components/ui/card";
import { reportRole } from "@/lib/section-access";

// The backend enforces the same rule (MANAGER or ADMIN, or a telecaller an Admin granted `section` to - Team Lead access); this only spares other roles a failed request.

/** Renders its children for managers and admins (and a telecaller granted `section`, as an admin); everyone else gets a plain "no access" card. */
export function ReportAccess({ section, children }: { section?: string; children: (role: "MANAGER" | "ADMIN") => ReactNode }) {
  const user = useAuthStore((s) => s.user);
  if (!user) return null;
  const role = reportRole(user, section);
  if (!role) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center justify-center gap-2 py-14 text-center">
          <ShieldAlert className="size-9 text-muted-foreground/40" />
          <p className="font-heading text-lg font-medium">This page is for managers and admins</p>
          <p className="text-sm text-muted-foreground">Ask your manager if you need these figures.</p>
        </CardContent>
      </Card>
    );
  }
  return <>{children(role)}</>;
}
