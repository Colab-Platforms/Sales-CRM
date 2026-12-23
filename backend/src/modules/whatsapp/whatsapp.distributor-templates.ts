import type { Prisma } from "../../../generated/prisma/client.js";
import type { DbClient } from "@/lib/leadScope.js";
import { buildMetaTemplatePayload } from "./whatsapp.template.meta-payload.js";
import type { TemplateComponents } from "./whatsapp.template.types.js";
import { quickReplyPayloads } from "./whatsapp.messaging.service.js";

// The two templates of the distributor follow-up conversation. They are only PREPARED here (local DRAFT rows): nothing in this file submits them to Meta, and a draft is never sendable.
// Submit them from Settings -> WhatsApp -> Templates ("Submit to Meta"); once Meta approves them, a sync turns them APPROVED and the automation starts using them.

export const DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME = "distributor_followup";
export const DISTRIBUTOR_INFO_TEMPLATE_NAME = "distributor_information";
/** The stable payload sent with the "Yes, I'm Interested" button and returned by Meta's webhook when it is tapped. */
export const DISTRIBUTOR_INTERESTED_PAYLOAD = "DISTRIBUTOR_INTERESTED";
export const DISTRIBUTOR_INTERESTED_LABEL = "Yes, I'm Interested";
/** The existing Google Drive folder holding the Distributor Information documents (supplied by the business - never change it here without them). */
export const DISTRIBUTOR_INFO_URL = "https://drive.google.com/drive/folders/13i4j0cADmYaUb7hGiRUWT2fPMuhhcPgy";

export const DISTRIBUTOR_FOLLOWUP_BODY = [
  "Namashkar {{distributor_name}} Ji,",
  "",
  "Aapne Aayush Herbal Masala ke distributor banne mein interest dikhaya tha.",
  "",
  "Hamari team ne aapse connect karne ki koshish ki, lekin aapse baat nahi ho paayi.",
  "",
  "Kya hum aapko aaj ya kal office timings mein call kar sakte hain?",
  "",
  "Agar aap chahein, toh aap humein directly +91 86556 11701 par bhi call kar sakte hain.",
  "",
  "Thank you",
  "",
  "Distribution Network Team",
  "Aayush Wellness Limited",
].join("\n");

export const DISTRIBUTOR_INFO_BODY = [
  "Namashkar {{distributor_name}} Ji,",
  "",
  "Aayush Herbal Masala ke distributor banne mein interest dikhane ke liye dhanyavaad!",
  "",
  "Aapki jaankari ke liye, humne apna Distributor Information document share kiya hai. Ismein aapko business aur products se judi zaroori details milengi.",
  "",
  "The document includes:",
  "",
  "• Company and product overview",
  "• Product range and ingredients",
  "• Investment details and business benefits",
  "• Distributor and Super Stockist opportunities",
  "• Company certificates and agreement details",
  "",
  "Distribution Network Team",
  "Aayush Wellness Limited",
].join("\n");

export interface DistributorTemplateDefinition {
  name: string;
  language: string;
  category: "MARKETING";
  body: string;
  variables: string[];
  components: { buttons: { type: "QUICK_REPLY" | "URL"; text: string; payload?: string; url?: string }[]; bodyExamples: Record<string, string> };
}

export const DISTRIBUTOR_TEMPLATES: DistributorTemplateDefinition[] = [
  {
    name: DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME,
    language: "hi", // Hindi, written in Roman script (Hinglish)
    category: "MARKETING",
    body: DISTRIBUTOR_FOLLOWUP_BODY,
    variables: ["distributor_name"],
    // Exactly one quick-reply button.
    components: { buttons: [{ type: "QUICK_REPLY", text: DISTRIBUTOR_INTERESTED_LABEL, payload: DISTRIBUTOR_INTERESTED_PAYLOAD }], bodyExamples: { distributor_name: "Ramesh Sharma" } },
  },
  {
    name: DISTRIBUTOR_INFO_TEMPLATE_NAME,
    language: "en", // Meta has no Hinglish language code; English is the closest supported one for this mixed-language text. Confirm when submitting.
    category: "MARKETING",
    body: DISTRIBUTOR_INFO_BODY,
    variables: ["distributor_name"],
    components: { buttons: [{ type: "URL", text: "View Distributor Info", url: DISTRIBUTOR_INFO_URL }], bodyExamples: { distributor_name: "Ramesh Sharma" } },
  },
];

const isUniqueViolation = (e: unknown) => typeof e === "object" && e !== null && (e as { code?: unknown }).code === "P2002";

/** Creates whichever of the two templates is missing, as a local DRAFT. A template that already exists under that name (in ANY language or status) is never changed or duplicated:
 *  the follow-up automation looks templates up by name, so a second same-name row would be ambiguous. Safe to run repeatedly and concurrently. Returns the names created. */
export async function ensureDistributorTemplates(db: DbClient): Promise<string[]> {
  const created: string[] = [];
  for (const t of DISTRIBUTOR_TEMPLATES) {
    const existing = await db.whatsAppTemplate.findFirst({ where: { provider: "META", name: t.name }, select: { id: true } });
    if (existing) continue;
    try {
      await db.whatsAppTemplate.create({
        data: { name: t.name, provider: "META", language: t.language, category: t.category, body: t.body, variables: t.variables, components: t.components, status: "DRAFT" },
      });
      created.push(t.name);
    } catch (e) {
      // A concurrent run created it between the check and the insert (unique provider+name+language): that is the intended end state.
      if (!isUniqueViolation(e)) throw e;
    }
  }
  return created;
}

/** Offline self-check of the definitions - no database, no network. Returns a list of problems (empty = every rule below holds). */
export function verifyDistributorTemplateDefinitions(): string[] {
  const problems: string[] = [];
  const [first, second] = DISTRIBUTOR_TEMPLATES;
  if (DISTRIBUTOR_TEMPLATES.length !== 2 || !first || !second) return ["Expected exactly two templates."];
  const expect = (ok: boolean, message: string) => { if (!ok) problems.push(message); };

  expect(first.name === "distributor_followup" && second.name === "distributor_information", "Template names must be distributor_followup and distributor_information.");
  expect(first.language === "hi" && second.language === "en", "Languages must be hi (template 1) and en (template 2).");
  for (const t of DISTRIBUTOR_TEMPLATES) {
    expect(t.category === "MARKETING", `${t.name}: category must be MARKETING.`);
    expect(JSON.stringify(t.variables) === JSON.stringify(["distributor_name"]), `${t.name}: the only variable must be distributor_name.`);
    expect(t.body.startsWith("Namashkar {{distributor_name}} Ji,"), `${t.name}: body must open with the distributor's name.`);
    expect(t.components.buttons.length === 1, `${t.name}: must have exactly one button.`);
    const meta = buildMetaTemplatePayload({ name: t.name, category: t.category, language: t.language, body: t.body, variables: t.variables, components: t.components as TemplateComponents });
    for (const err of meta.errors) problems.push(`${t.name}: ${err}`);
  }
  const b1 = first.components.buttons[0];
  expect(b1?.type === "QUICK_REPLY" && b1.text === DISTRIBUTOR_INTERESTED_LABEL && b1.payload === "DISTRIBUTOR_INTERESTED" && b1.url === undefined, "Template 1 must have one quick-reply button 'Yes, I'm Interested' with payload DISTRIBUTOR_INTERESTED.");
  const sent = quickReplyPayloads(first.components as unknown as Prisma.JsonValue);
  expect(sent.length === 1 && sent[0]?.index === 0 && sent[0]?.payload === "DISTRIBUTOR_INTERESTED", "Template 1 must send payload DISTRIBUTOR_INTERESTED at button index 0.");
  const b2 = second.components.buttons[0];
  expect(b2?.type === "URL" && b2.text === "View Distributor Info" && b2.url === "https://drive.google.com/drive/folders/13i4j0cADmYaUb7hGiRUWT2fPMuhhcPgy" && b2.payload === undefined, "Template 2 must have one static URL button 'View Distributor Info' with the supplied Drive folder URL.");
  expect(quickReplyPayloads(second.components as unknown as Prisma.JsonValue).length === 0, "Template 2 must send no quick-reply payload.");
  return problems;
}
