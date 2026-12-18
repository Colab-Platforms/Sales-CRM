// WHAT THE USER REVIEWED. A snapshot of everything about a template that decides what a recipient receives: name, language, category, body, the variables in order, and the header, footer and
// buttons as Meta reports them. The preview returns its fingerprint, "send" must quote it, the batch stores the snapshot, and it is compared again at the moment of sending. Also the fingerprint of
// a send request, so a reused request key can never pass off a CHANGED message as already sent. Pure - no database, no network.

import { createHash } from "node:crypto";
import { readProviderStructure, type StoredComponent } from "../whatsapp/whatsapp.template.structure.js";
import { fieldsForTemplate } from "./report-automation.customer-message.template.js";

export interface ReviewableTemplate { name: string; language: string; category: string | null; body: string; variables: unknown; components: unknown }

export interface TemplateSnapshot {
  version: 1;
  name: string;
  language: string;
  category: string;
  body: string;
  variables: string[];
  /** HEADER / BODY / FOOTER / BUTTONS (and anything else Meta reports), in a stable order; button order is kept. null = never recorded. */
  components: StoredComponent[] | null;
}

/** JSON with object keys sorted: the database does not keep key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).filter((k) => (value as Record<string, unknown>)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const normalizeComponent = (c: StoredComponent): StoredComponent => ({ ...c, ...(c.type === "HEADER" ? { format: c.format ?? "TEXT" } : {}) });

export function snapshotOf(template: ReviewableTemplate): TemplateSnapshot {
  const structure = readProviderStructure(template.components);
  return {
    version: 1,
    name: template.name,
    language: template.language,
    category: (template.category ?? "").toUpperCase(),
    body: template.body,
    variables: fieldsForTemplate(template).map((f) => f.name),
    components: structure ? structure.components.map(normalizeComponent).sort((a, b) => a.type.localeCompare(b.type) || canonicalJson(a).localeCompare(canonicalJson(b))) : null,
  };
}

export const reviewTokenOf = (template: ReviewableTemplate): string => sha256(canonicalJson(snapshotOf(template)));

const part = (snapshot: TemplateSnapshot, type: string) => canonicalJson((snapshot.components ?? []).filter((c) => c.type === type));

/** What differs between the reviewed snapshot and the template now, in words a user understands. Empty = identical. */
export function changedParts(reviewed: TemplateSnapshot, current: TemplateSnapshot): string[] {
  const changed: string[] = [];
  if (reviewed.name !== current.name) changed.push("name");
  if (reviewed.language !== current.language) changed.push("language");
  if (reviewed.category !== current.category) changed.push("category");
  if (reviewed.body !== current.body || part(reviewed, "BODY") !== part(current, "BODY")) changed.push("body");
  if (canonicalJson(reviewed.variables) !== canonicalJson(current.variables)) changed.push("variables (names or order)");
  for (const [type, label] of [["HEADER", "header"], ["FOOTER", "footer"], ["BUTTONS", "buttons"]] as const) if (part(reviewed, type) !== part(current, type)) changed.push(label);
  // anything else, including a part Meta added that this code does not name
  if (changed.length === 0 && canonicalJson(reviewed) !== canonicalJson(current)) changed.push("structure");
  return changed;
}

export function readSnapshot(value: unknown): TemplateSnapshot | null {
  const s = value as Partial<TemplateSnapshot> | null;
  return s && typeof s === "object" && s.version === 1 && typeof s.body === "string" && typeof s.name === "string" && Array.isArray(s.variables) ? (s as TemplateSnapshot) : null;
}

export interface SendRequest { templateId: string; reviewToken: string; values: Record<string, unknown>; leadIds: string[]; reportRecipientIds?: string[]; contactIds?: string[]; sendAt?: string | null }

/** Everything the user chose for one send. Recipient order and duplicate ids do not matter; values are compared the way they are sent (trimmed). */
export function requestHashOf(input: SendRequest): string {
  const values = Object.fromEntries(Object.entries(input.values).map(([k, v]) => [k, String(v ?? "").trim()]));
  const sendAt = input.sendAt ? (Number.isNaN(new Date(input.sendAt).getTime()) ? input.sendAt : new Date(input.sendAt).toISOString()) : null;
  const ids = (list: string[] = []) => [...new Set(list)].sort();
  // contactIds only when used, so the fingerprint of every request made without them stays exactly what it was
  return sha256(canonicalJson({ templateId: input.templateId, reviewToken: input.reviewToken, values, leadIds: ids(input.leadIds), reportRecipientIds: ids(input.reportRecipientIds), ...(input.contactIds?.length ? { contactIds: ids(input.contactIds) } : {}), sendAt }));
}
