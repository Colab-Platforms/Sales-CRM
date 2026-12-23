// Prepares the two distributor follow-up WhatsApp templates as local DRAFT rows.
//
//   npm run distributor:templates                         check  - offline: validates the definitions and prints them. NO database, NO network.
//   npm run distributor:templates -- status               status - READ-ONLY: shows which templates exist in the database DATABASE_URL points to.
//   npm run distributor:templates -- create --host <h>    create - inserts the missing templates as DRAFT. <h> must equal the database host (printed by status).
//
// What it never does: submit anything to Meta, send a message, change an existing template, or touch any table other than whatsapp_templates.
// Safe to run repeatedly: a template that already exists under the same name (any language, any status) is left exactly as it is.
// After "create", submit each template from Settings -> WhatsApp -> Templates ("Submit to Meta"), then sync; the automation only uses APPROVED templates.
import "dotenv/config";
import {
  DISTRIBUTOR_TEMPLATES,
  ensureDistributorTemplates,
  verifyDistributorTemplateDefinitions,
} from "../modules/whatsapp/whatsapp.distributor-templates.js";
import { buildMetaTemplatePayload } from "../modules/whatsapp/whatsapp.template.meta-payload.js";
import type { TemplateComponents } from "../modules/whatsapp/whatsapp.template.types.js";

const [command = "check", ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i > -1 ? rest[i + 1] : undefined;
};

// Postgres jsonb does not keep key order, so compare with keys sorted.
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

function printDefinitions() {
  for (const t of DISTRIBUTOR_TEMPLATES) {
    const meta = buildMetaTemplatePayload({ name: t.name, category: t.category, language: t.language, body: t.body, variables: t.variables, components: t.components as TemplateComponents });
    console.log(`\n=== ${t.name}  [${t.category}, language ${t.language}] ===\nvariables: ${t.variables.map((v) => `{{${v}}}`).join(", ")}\nbuttons:   ${JSON.stringify(t.components.buttons)}\n--- body ---\n${t.body}\n--- request Meta would receive on "Submit to Meta" (nothing is submitted by this script) ---\n${JSON.stringify(meta.payload, null, 2)}`);
  }
}

// Only the host is ever printed - never the user, password or full connection string.
function databaseHost(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set.");
  return new URL(url).hostname;
}

const problems = verifyDistributorTemplateDefinitions();
if (problems.length > 0) {
  console.error(`The template definitions failed their self-check - nothing was done:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}

if (command === "check") {
  printDefinitions();
  console.log("\nSelf-check passed: names, languages, category, variable, quick-reply payload, URL button and Meta request shape are all as specified. No database was contacted.");
} else if (command === "status" || command === "create") {
  const host = databaseHost();
  console.log(`Database host: ${host}`);
  if (command === "create" && flag("host") !== host) {
    console.error(`Refusing to write: --host must equal the host of the database you intend to change (shown on the line above).`);
    process.exit(1);
  }
  const { prisma } = await import("../lib/prisma.js");
  try {
    const show = async (label: string) => {
      console.log(`\n${label}`);
      for (const t of DISTRIBUTOR_TEMPLATES) {
        const rows = await prisma.whatsAppTemplate.findMany({ where: { provider: "META", name: t.name }, select: { language: true, status: true, category: true, components: true } });
        if (rows.length === 0) console.log(`  ${t.name}: not present`);
        for (const r of rows) {
          const same = canonical(r.components) === canonical(t.components) && r.language === t.language && r.category === t.category;
          console.log(`  ${t.name}: ${r.status}, language ${r.language}${same ? "" : "  (differs from the definition - left untouched)"}`);
        }
      }
    };
    await show("Before:");
    if (command === "create") {
      const created = await ensureDistributorTemplates(prisma);
      console.log(created.length ? `\nCreated as DRAFT: ${created.join(", ")}` : "\nNothing to create - both templates already exist.");
      await show("After:");
    }
  } finally {
    await prisma.$disconnect();
  }
} else {
  console.log("Commands: check (default, offline) | status (read-only) | create --host <database host>");
}
