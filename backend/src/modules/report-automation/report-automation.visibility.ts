// WHOSE FIGURES A REPORT MAY CARRY. The telecaller figures (text report, Excel) and the abandoned-checkout figures are limited to the owner's own team by the services that produce them. The website and
// Shopify order figures are not: they come from every order in the store, with no team to narrow them by. So only an Admin's report may carry them; for anyone else they are never read, never sent,
// and never shown - not even from a snapshot that was stored earlier. Pure rules, so every path (send, retry, reply, history, page status) applies the same one.

import { Role } from "../../../generated/prisma/enums.js";
import { variableNames } from "./report-automation.sender.js";
import type { SelectedTemplateStatus, SummaryTemplateStatus } from "./report-automation.summary-template.js";
import { isShopifySummarySet, UNAVAILABLE, type StructuredValues, type TemplateMetrics } from "./report-automation.template-metrics.js";

export const seesCompanyFigures = (role: Role): boolean => role === Role.ADMIN;

export const COMPANY_FIGURES_ADMIN_ONLY = "The Shopify Orders Summary covers every order in the company, so only an Admin's report can send it. Select a team report template instead.";

/** The template values that come from the whole store. Everything else (the report date, the abandoned-checkout figures) is the owner's own. */
export const COMPANY_WIDE_VALUES = ["web_total_orders", "web_total_revenue", "web_cod_orders", "web_prepaid_orders", "web_other_orders", "total_shopify_orders", "website_orders", "telecaller_orders", "total_revenue"] as const;

export function valuesFor<T extends Partial<StructuredValues> | Record<string, string>>(role: Role, values: T): T {
  if (seesCompanyFigures(role)) return values;
  const out: Record<string, string> = { ...(values as Record<string, string>) };
  for (const key of COMPANY_WIDE_VALUES) if (key in out) out[key] = UNAVAILABLE;
  return out as T;
}

export const metricsFor = (role: Role, metrics: TemplateMetrics): TemplateMetrics => (seesCompanyFigures(role) ? metrics : { website: null, shopify: null, abandoned: metrics.abandoned });

/** The raw numbers stored beside a snapshot's values. Built from an allow-list, so a section added later is hidden until it is shown to be team-limited. */
export const figuresFor = <T extends { abandoned?: unknown }>(role: Role, figures: T): T | { website: null; shopify: null; abandoned: unknown } =>
  seesCompanyFigures(role) ? figures : { website: null, shopify: null, abandoned: figures?.abandoned ?? null };

interface TemplateRow {
  name: string;
  language: string;
  provider: string;
}

/** The page's template lists: for a non-Admin a Shopify Orders Summary template moves from "usable" to "cannot be used", with the reason. `templates` carry the variables that identify it. */
export function templateListsFor<U extends TemplateRow & { status: string }>(role: Role, lists: { usable: U[]; unusable: (U & { reason: string })[] }, templates: readonly (TemplateRow & { variables: unknown })[]) {
  if (seesCompanyFigures(role)) return lists;
  const key = (t: TemplateRow) => `${t.provider}:${t.name}:${t.language}`;
  const companyWide = new Set(templates.filter((t) => isShopifySummarySet(variableNames(t.variables))).map(key));
  return {
    usable: lists.usable.filter((t) => !companyWide.has(key(t))),
    unusable: [...lists.unusable, ...lists.usable.filter((t) => companyWide.has(key(t))).map((t) => ({ ...t, reason: COMPANY_FIGURES_ADMIN_ONLY }))],
  };
}

export const summaryStatusFor = (role: Role, status: SummaryTemplateStatus): SummaryTemplateStatus => (seesCompanyFigures(role) ? status : { ...status, state: "ADMIN_ONLY", reason: COMPANY_FIGURES_ADMIN_ONLY });

export const selectedStatusFor = (role: Role, selected: SelectedTemplateStatus | null): SelectedTemplateStatus | null =>
  !selected || seesCompanyFigures(role) || selected.sends !== "SHOPIFY_SUMMARY" ? selected : { ...selected, usable: false, reason: COMPANY_FIGURES_ADMIN_ONLY };
