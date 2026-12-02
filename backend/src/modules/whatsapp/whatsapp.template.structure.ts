// The COMPLETE structure of a Meta template (HEADER / BODY / FOOTER / BUTTONS, and anything newer), as Meta reports it at sync time, and what it would need at send time.
// Customer Message supplies BODY variables only. Every other part must be static; anything that would need a header or button value (or that this code does not recognise) makes the template "cannot send",
// with the exact reason. Fail closed: an unknown part is never assumed to be harmless, and a template whose structure was never recorded is not sendable until it is synced again. Pure - no I/O.

export interface StoredButton { type: string; text?: string; url?: string }
export interface StoredComponent { type: string; format?: string; text?: string; buttons?: StoredButton[] }
export interface ProviderTemplateStructure { version: 1; components: StoredComponent[] }

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** Keeps only what decides sendability and the preview. Meta's example values and media handles are not stored. */
export function toProviderStructure(raw: unknown): ProviderTemplateStructure | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const components: StoredComponent[] = raw.map((entry) => {
    const c = obj(entry) ?? {};
    const out: StoredComponent = { type: (str(c.type) ?? "UNKNOWN").toUpperCase() };
    const format = str(c.format);
    if (format) out.format = format.toUpperCase();
    const text = str(c.text);
    if (text !== undefined) out.text = text;
    if (Array.isArray(c.buttons)) {
      out.buttons = c.buttons.map((b) => {
        const x = obj(b) ?? {};
        return { type: (str(x.type) ?? "UNKNOWN").toUpperCase(), ...(str(x.text) !== undefined ? { text: str(x.text) } : {}), ...(str(x.url) !== undefined ? { url: str(x.url) } : {}) };
      });
    }
    return out;
  });
  return { version: 1, components };
}

/** Reads the structure saved under components.providerStructure; null when it was never recorded (or is not in a shape this code understands). */
export function readProviderStructure(components: unknown): ProviderTemplateStructure | null {
  const s = obj(obj(components)?.providerStructure);
  return s && s.version === 1 && Array.isArray(s.components) && s.components.every((c) => obj(c) && typeof (c as StoredComponent).type === "string") ? (s as unknown as ProviderTemplateStructure) : null;
}

/** Same structure, whatever order the keys are in (the database does not keep JSON key order). */
export function sameStructure(a: ProviderTemplateStructure | null, b: ProviderTemplateStructure | null): boolean {
  const canonical = (v: unknown): string => (Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v ?? null));
  return canonical(a) === canonical(b);
}

export interface StaticParts { header: string | null; footer: string | null; buttons: string[] }

const VARIABLE = /\{\{/;
const MEDIA_WORD: Record<string, string> = { IMAGE: "an image", VIDEO: "a video", DOCUMENT: "a document" };
const BUTTON_REASONS: Record<string, string> = {
  COPY_CODE: "has a copy-code button, which needs a code value on every send",
  OTP: "has a one-time-password button, which needs the code on every send",
  FLOW: "has a WhatsApp Flow button, which needs Flow send data",
  CATALOG: "has a catalogue button, which needs product data",
  MPM: "has a multi-product button, which needs a product list on every send",
  SPM: "has a single-product button, which needs a product on every send",
};
const MISSING = "The CRM cannot supply this from Customer Message.";

/** Why this template's header / footer / buttons make it unsendable from Customer Message. Empty = those parts are static and need nothing at send time. */
export function structureProblems(structure: ProviderTemplateStructure | null, category?: string | null): string[] {
  if (!structure) return ["The CRM has not recorded this template's header, footer and buttons yet, so it cannot confirm that nothing else is needed. Press Sync from Meta."];
  const problems: string[] = [];
  if ((category ?? "").toUpperCase() === "AUTHENTICATION") problems.push(`It is an authentication (one-time password) template, which needs a code on every send. ${MISSING}`);
  if (structure.components.filter((c) => c.type === "BODY").length !== 1) problems.push("Meta did not report exactly one message body for this template.");
  for (const c of structure.components) {
    if (c.type === "BODY") continue;
    if (c.type === "HEADER") {
      const format = c.format ?? "TEXT";
      if (format === "TEXT") {
        if (VARIABLE.test(c.text ?? "")) problems.push(`Its text header contains a variable (${c.text}), which needs a header value on every send. ${MISSING}`);
        else if (!c.text?.trim()) problems.push("Meta reported a text header without any text.");
      } else if (MEDIA_WORD[format]) problems.push(`It has ${MEDIA_WORD[format]} header: a file must be attached on every send. ${MISSING}`);
      else if (format === "LOCATION") problems.push(`It has a location header, which needs a location on every send. ${MISSING}`);
      else problems.push(`It has a header of an unsupported type (${format}). ${MISSING}`);
    } else if (c.type === "FOOTER") {
      if (VARIABLE.test(c.text ?? "")) problems.push(`Its footer contains a variable (${c.text}). ${MISSING}`);
    } else if (c.type === "BUTTONS") {
      for (const b of c.buttons ?? []) {
        const label = b.text ? ` "${b.text}"` : "";
        if (b.type === "QUICK_REPLY" || b.type === "PHONE_NUMBER") {
          if (VARIABLE.test(b.text ?? "")) problems.push(`Its button${label} contains a variable. ${MISSING}`);
        } else if (b.type === "URL") {
          if (!b.url) problems.push(`Meta did not report the address of the link button${label}.`);
          else if (VARIABLE.test(b.url) || VARIABLE.test(b.text ?? "")) problems.push(`Its link button${label} has a dynamic address (${b.url}), which needs a value on every send. ${MISSING}`);
        } else problems.push(BUTTON_REASONS[b.type] ? `It ${BUTTON_REASONS[b.type]}. ${MISSING}` : `It has a button of an unsupported type (${b.type}). ${MISSING}`);
      }
      if (!c.buttons?.length) problems.push("Meta reported a buttons block without any buttons.");
    } else problems.push(`It contains a part this CRM does not support (${c.type}). ${MISSING}`);
  }
  return problems;
}

/** The fixed parts shown around the body in the preview (only meaningful when there is no structure problem). */
export function staticParts(structure: ProviderTemplateStructure | null): StaticParts {
  const find = (type: string) => structure?.components.find((c) => c.type === type);
  const header = find("HEADER");
  return {
    header: header && (header.format ?? "TEXT") === "TEXT" ? (header.text ?? null) : null,
    footer: find("FOOTER")?.text ?? null,
    buttons: (find("BUTTONS")?.buttons ?? []).map((b) => b.text ?? b.type),
  };
}
