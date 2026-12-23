// Distributor follow-up: template definitions, Meta payloads, the inbound button-tap parser and the send-time payload. Everything here is local: no Meta call is ever made.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildMetaTemplatePayload } from "./whatsapp.template.meta-payload.js";
import { validateCreateTemplate } from "./whatsapp.template.validators.js";
import { MetaCloudApiProvider, type MetaCloudApiCredentials } from "./whatsapp.meta.provider.js";
import { extractTemplateVariables, renderTemplateBody } from "./whatsapp.template.variables.js";
import { quickReplyPayloads } from "./whatsapp.messaging.service.js";
import { resolveTemplateVariables } from "./whatsapp.variable-resolver.js";
import { isDistributorInterest } from "./whatsapp.followup.service.js";
import {
  DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME,
  DISTRIBUTOR_INFO_TEMPLATE_NAME,
  DISTRIBUTOR_INFO_URL,
  DISTRIBUTOR_INTERESTED_PAYLOAD,
  DISTRIBUTOR_TEMPLATES,
} from "./whatsapp.distributor-templates.js";

const [FOLLOWUP, INFO] = DISTRIBUTOR_TEMPLATES;
const creds: MetaCloudApiCredentials = { phoneNumberId: "1", businessAccountId: "2", accessToken: "tok", appSecret: "sec", verifyToken: "ver", graphApiVersion: "v21.0" };
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe("template definitions", () => {
  it("template 1: name, language, one quick-reply button with the stable payload", () => {
    assert.equal(FOLLOWUP!.name, "distributor_followup");
    assert.equal(FOLLOWUP!.language, "en");
    assert.equal(FOLLOWUP!.category, "MARKETING");
    assert.deepEqual(FOLLOWUP!.variables, ["distributor_name"]);
    assert.deepEqual(FOLLOWUP!.components.buttons, [{ type: "QUICK_REPLY", text: "Yes, I'm Interested", payload: "DISTRIBUTOR_INTERESTED" }]);
    assert.equal(FOLLOWUP!.components.buttons.length, 1);
  });

  it("template 1 body is the agreed text, with the fixed contact number", () => {
    assert.match(FOLLOWUP!.body, /^Namashkar \{\{distributor_name\}\} Ji,\n\nAapne Aayush Herbal Masala ke distributor banne mein interest dikhaya tha\./);
    assert.match(FOLLOWUP!.body, /directly \+91 86556 11701 par bhi call kar sakte hain\./);
    assert.match(FOLLOWUP!.body, /Thank you\n\nDistribution Network Team\nAayush Wellness Limited$/);
    assert.doesNotMatch(FOLLOWUP!.body, /later/i); // no "Call Me Later" wording
    assert.deepEqual(extractTemplateVariables(FOLLOWUP!.body).variables, ["distributor_name"]);
  });

  it("template 2: English, one URL button to the supplied Google Drive link", () => {
    assert.equal(INFO!.name, "_distributor_information_2nd_template");
    assert.equal(INFO!.language, "en");
    assert.equal(INFO!.category, "MARKETING");
    assert.deepEqual(INFO!.variables, ["distributor_name"]);
    assert.equal(DISTRIBUTOR_INFO_URL, "https://drive.google.com/drive/folders/13i4j0cADmYaUb7hGiRUWT2fPMuhhcPgy");
    assert.deepEqual(INFO!.components.buttons, [{ type: "URL", text: "View Distributor Info", url: DISTRIBUTOR_INFO_URL }]);
    for (const line of ["Company and product overview", "Product range and ingredients", "Investment details and business benefits", "Distributor and Super Stockist opportunities", "Company certificates and agreement details"]) assert.ok(INFO!.body.includes(`• ${line}`), line);
    assert.match(INFO!.body, /dhanyavaad!/);
  });

  it("both build a valid Meta submission payload (not submitted anywhere) and pass the template validator", () => {
    for (const t of DISTRIBUTOR_TEMPLATES) {
      const built = buildMetaTemplatePayload({ name: t.name, category: t.category, language: t.language, body: t.body, variables: t.variables, components: t.components });
      assert.deepEqual(built.errors, [], t.name);
      assert.equal(built.payload?.parameter_format, "named");
      const buttons = (built.payload!.components.find((c) => c.type === "BUTTONS") as { buttons: Record<string, unknown>[] }).buttons;
      assert.equal(buttons.length, 1);
      assert.equal(validateCreateTemplate({ name: t.name, provider: "META", language: t.language, category: t.category, body: t.body, components: t.components }).error, null, t.name);
    }
    const first = buildMetaTemplatePayload({ ...FOLLOWUP!, components: FOLLOWUP!.components, category: "MARKETING" });
    assert.deepEqual((first.payload!.components.find((c) => c.type === "BUTTONS") as any).buttons, [{ type: "QUICK_REPLY", text: "Yes, I'm Interested" }]); // the payload is a send-time value, never part of the submission
    const second = buildMetaTemplatePayload({ ...INFO!, components: INFO!.components, category: "MARKETING" });
    assert.deepEqual((second.payload!.components.find((c) => c.type === "BUTTONS") as any).buttons, [{ type: "URL", text: "View Distributor Info", url: DISTRIBUTOR_INFO_URL }]);
  });

  it("{{distributor_name}} resolves from the lead's name in both", () => {
    for (const t of DISTRIBUTOR_TEMPLATES) {
      const r = resolveTemplateVariables(t.variables, { lead: { firstName: "Ramesh", lastName: "Sharma", mobile: null, normalizedMobile: null, email: null }, order: null });
      assert.deepEqual(r.errors, []);
      assert.match(renderTemplateBody(t.body, r.values), /^Namashkar Ramesh Sharma Ji,/);
    }
  });
});

describe("sending the quick-reply payload", () => {
  it("quickReplyPayloads reads the payload of each quick-reply button by position", () => {
    assert.deepEqual(quickReplyPayloads(FOLLOWUP!.components as never), [{ index: 0, payload: DISTRIBUTOR_INTERESTED_PAYLOAD }]);
    assert.deepEqual(quickReplyPayloads(INFO!.components as never), []);
    assert.deepEqual(quickReplyPayloads(null as never), []);
  });

  it("Meta send carries the button component with the payload; a template without one sends only the body", async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => { bodies.push(JSON.parse(init.body as string)); return ok({ messages: [{ id: "wamid.X" }] }); }) as typeof fetch;
    const p = new MetaCloudApiProvider(creds, { fetchImpl });
    await p.sendTemplateMessage({ to: "+919800000001", templateName: DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME, params: ["Ramesh"], paramNames: ["distributor_name"], languageCode: "hi", buttonPayloads: [{ index: 0, payload: "DISTRIBUTOR_INTERESTED" }] });
    await p.sendTemplateMessage({ to: "+919800000001", templateName: DISTRIBUTOR_INFO_TEMPLATE_NAME, params: ["Ramesh"], paramNames: ["distributor_name"], languageCode: "en" });
    assert.equal(bodies[0].template.language.code, "hi");
    assert.deepEqual(bodies[0].template.components, [
      { type: "body", parameters: [{ type: "text", parameter_name: "distributor_name", text: "Ramesh" }] },
      { type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: "DISTRIBUTOR_INTERESTED" }] },
    ]);
    assert.deepEqual(bodies[1].template.components, [{ type: "body", parameters: [{ type: "text", parameter_name: "distributor_name", text: "Ramesh" }] }]); // the URL button is static: nothing to send
  });
});

describe("reading a button tap from the Meta webhook", () => {
  const envelope = (message: Record<string, unknown>) => ({ object: "whatsapp_business_account", entry: [{ changes: [{ value: { metadata: { display_phone_number: "918655611701" }, messages: [{ from: "919800000001", id: "wamid.IN1", timestamp: "1766400000", ...message }] } }] }] });
  const parse = (m: Record<string, unknown>) => new MetaCloudApiProvider(creds).parseIncomingWebhook(envelope(m));

  it("a template quick-reply (type: button) keeps the label and payload", () => {
    const [msg] = parse({ type: "button", button: { payload: "DISTRIBUTOR_INTERESTED", text: "Yes, I'm Interested" }, context: { from: "918655611701", id: "wamid.OUT1" } });
    assert.equal(msg!.messageType, "INTERACTIVE");
    assert.deepEqual(msg!.interactive, { kind: "BUTTON_REPLY", text: "Yes, I'm Interested", payload: "DISTRIBUTOR_INTERESTED" });
    assert.equal(msg!.replyToProviderMessageId, "wamid.OUT1");
    assert.equal(msg!.text, null);
  });

  it("an interactive button_reply keeps title and id", () => {
    const [msg] = parse({ type: "interactive", interactive: { type: "button_reply", button_reply: { id: "DISTRIBUTOR_INTERESTED", title: "Yes, I'm Interested" } } });
    assert.deepEqual(msg!.interactive, { kind: "BUTTON_REPLY", text: "Yes, I'm Interested", payload: "DISTRIBUTOR_INTERESTED" });
  });

  it("plain text and other types carry no button", () => {
    assert.equal(parse({ type: "text", text: { body: "hello" } })[0]!.interactive, null);
    assert.equal(parse({ type: "image", image: { id: "m1" } })[0]!.interactive, null);
  });
});

describe("recognising the distributor's 'Yes, I'm Interested'", () => {
  const tap = (payload: string | null, text: string | null) => ({ kind: "BUTTON_REPLY" as const, payload, text });
  it("by its stable payload", () => assert.equal(isDistributorInterest(tap("DISTRIBUTOR_INTERESTED", "anything")), true));
  it("by its label, only as a reply to our own follow-up template (Meta returns the label when no payload was sent)", () => {
    assert.equal(isDistributorInterest(tap("Yes, I'm Interested", "Yes, I’m Interested"), "distributor_followup"), true);
    assert.equal(isDistributorInterest(tap(null, "Yes, I'm Interested"), "some_other_template"), false);
    assert.equal(isDistributorInterest(tap(null, "Yes, I'm Interested"), null), false);
  });
  it("not any other button or message", () => {
    assert.equal(isDistributorInterest(tap("OTHER", "No thanks"), "distributor_followup"), false);
    assert.equal(isDistributorInterest(null), false);
  });
});
