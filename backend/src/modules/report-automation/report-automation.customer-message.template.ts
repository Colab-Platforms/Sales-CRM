// Pure helpers for the Customer Message section: the fields an approved template needs, the rules Meta applies to a template body and to variable values, the preview text, and the ordered
// parameters of the WhatsApp payload. No database, no network - the same functions are used by the preview, the send and the tests, so what the user reviewed is what is sent.
import { checkVariablePlacement, extractTemplateVariables } from "../whatsapp/whatsapp.template.variables.js";

export { checkVariablePlacement };
export type { PlacementIssue } from "../whatsapp/whatsapp.template.variables.js";

/** Friendly labels for variable names we know (the Daily Sales Report fields). Any other name is turned into a readable label: `order_total` -> "Order Total". */
const KNOWN_LABELS: Record<string, string> = {
  report_date: "Report Date",
  total_order_count: "Total Order Count",
  shopify_orders: "Shopify Orders",
  shopify_revenue: "Shopify Revenue",
  other_orders: "Other Platforms Orders",
  other_revenue: "Other Platforms Revenue",
  telecaller_orders: "Telecaller Orders",
  telecaller_revenue: "Telecaller Revenue",
  cod_revenue: "COD Revenue",
  prepaid_revenue: "Prepaid Revenue",
  total_revenue: "Total Revenue",
};

export function variableLabel(name: string): string {
  if (KNOWN_LABELS[name]) return KNOWN_LABELS[name]!;
  if (/^\d+$/.test(name)) return `Variable ${name}`;
  return name
    .split("_")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export interface TemplateField { name: string; label: string; position: number }

/** One input per variable, in the order the variables first appear in the template body (the order of the WhatsApp payload). */
export function fieldsForTemplate(template: { body: string; variables: unknown }): TemplateField[] {
  const stored = Array.isArray(template.variables) ? template.variables.flatMap((v: unknown) => (typeof v === "string" ? [v] : v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string" ? [(v as { name: string }).name] : [])) : [];
  // The body is the text Meta holds, so it decides which fields exist and their order - a stored list that fell behind can never drop one. The stored names are used only when the body has none to read.
  const fromBody = extractTemplateVariables(template.body).variables;
  const names = fromBody.length > 0 ? fromBody : stored;
  return names.map((name, i) => ({ name, label: variableLabel(name), position: i + 1 }));
}

// ------------------------------------------------------------------------------------------------ values

const PLACEHOLDER = /{{s*[^{}]*?s*}}/g;
export const MAX_VALUE_LENGTH = 1024;

/** The problem with one typed value, or null. Meta refuses empty parameters, new lines, tabs and runs of four or more spaces inside a template parameter. */
export function valueProblem(label: string, value: string): string | null {
  if (value.trim() === "") return `${label} is required.`;
  if (/[\n\r\t]/.test(value)) return `${label} cannot contain a new line or tab (WhatsApp does not allow it inside a template value).`;
  if (/ {4,}/.test(value)) return `${label} cannot contain four or more spaces in a row.`;
  if (value.length > MAX_VALUE_LENGTH) return `${label} is too long (at most ${MAX_VALUE_LENGTH} characters).`;
  return null;
}

export interface ResolvedValues { ok: boolean; errors: string[]; values: { name: string; value: string }[]; unknown: string[] }

/** Checks the typed values against the template's fields and returns them in the template's own order. Missing, empty or unknown names are reported by name. */
export function resolveValues(fields: TemplateField[], given: Record<string, unknown>): ResolvedValues {
  const errors: string[] = [];
  const values: { name: string; value: string }[] = [];
  for (const f of fields) {
    const raw = given[f.name];
    const value = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
    const problem = valueProblem(f.label, value);
    if (problem) errors.push(problem);
    values.push({ name: f.name, value });
  }
  const unknown = Object.keys(given).filter((k) => !fields.some((f) => f.name === k));
  if (unknown.length > 0) errors.push(`Not a field of this template: ${unknown.join(", ")}.`);
  return { ok: errors.length === 0, errors, values, unknown };
}

/** The finished message: every {{name}} replaced by its value. Used for the preview and stored with the batch. */
export function renderMessage(body: string, values: { name: string; value: string }[]): string {
  const map = new Map(values.map((v) => [v.name, v.value]));
  return body.replace(PLACEHOLDER, (m) => {
    const name = m.replace(/^\{\{\s*|\s*\}\}$/g, "");
    return map.has(name) ? map.get(name)! : m;
  });
}

/** The WhatsApp payload parameters in the template's variable order, with the parameter names (Meta's named-parameter format). */
export function payloadParams(values: { name: string; value: string }[]): { params: string[]; paramNames: string[] } {
  return { params: values.map((v) => v.value), paramNames: values.map((v) => v.name) };
}
