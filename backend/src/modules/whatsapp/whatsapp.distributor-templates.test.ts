import assert from "node:assert/strict";
import { test } from "node:test";
import { DISTRIBUTOR_INFO_TEMPLATE_NAME, DISTRIBUTOR_TEMPLATES, ensureDistributorTemplates, verifyDistributorTemplateDefinitions } from "./whatsapp.distributor-templates.js";
import type { DbClient } from "@/lib/leadScope.js";

test("the template definitions satisfy every specified rule", () => {
  assert.deepEqual(verifyDistributorTemplateDefinitions(), []);
});

test("template 2 carries the exact supplied Drive folder URL as a static URL button", () => {
  const button = DISTRIBUTOR_TEMPLATES[1]?.components.buttons[0];
  assert.deepEqual(button, { type: "URL", text: "View Distributor Info", url: "https://drive.google.com/drive/folders/13i4j0cADmYaUb7hGiRUWT2fPMuhhcPgy" });
});

function fakeDb(existing: string[], failCreateWithUnique = false) {
  const created: string[] = [];
  const db = {
    whatsAppTemplate: {
      async findFirst({ where }: { where: { name: string } }) { return existing.includes(where.name) ? { id: "x" } : null; },
      async create({ data }: { data: { name: string } }) {
        if (failCreateWithUnique) throw Object.assign(new Error("unique"), { code: "P2002" });
        created.push(data.name);
        return {};
      },
    },
  } as unknown as DbClient;
  return { db, created };
}

test("ensure creates only what is missing, matching by name in any language", async () => {
  const { db, created } = fakeDb(["distributor_followup"]);
  assert.deepEqual(await ensureDistributorTemplates(db), [DISTRIBUTOR_INFO_TEMPLATE_NAME]);
  assert.deepEqual(created, [DISTRIBUTOR_INFO_TEMPLATE_NAME]);
  const again = fakeDb(["distributor_followup", DISTRIBUTOR_INFO_TEMPLATE_NAME]);
  assert.deepEqual(await ensureDistributorTemplates(again.db), []);
});

test("ensure treats a concurrent creation (unique violation) as already done", async () => {
  const { db } = fakeDb([], true);
  assert.deepEqual(await ensureDistributorTemplates(db), []);
});
