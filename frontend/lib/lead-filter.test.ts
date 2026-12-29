// Run with: ../backend/node_modules/.bin/tsx --test lib/lead-filter.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { leadSourceOptions } from "./lead-filter";

const names = (sources: { name: string; type: string }[]) => leadSourceOptions(sources).map((s) => s.name);
const inbound = { name: "WhatsApp Inbound", type: "WHATSAPP" };

describe("source filter options on the Leads table", () => {
  it("offers only the inbound WhatsApp source, not the ones an import file created", () => {
    const sources = [{ name: "WHATSAP", type: "MANUAL" }, { name: "Shopify", type: "MANUAL" }, inbound, { name: "WhatsApp", type: "MANUAL" }, { name: "Whats App", type: "MANUAL" }];
    assert.deepEqual(names(sources), ["Shopify", "WhatsApp Inbound"]);
  });
  it("goes by the type, so a renamed inbound source stays", () => {
    assert.deepEqual(names([{ name: "WhatsApp", type: "WHATSAPP" }, { name: "WhatsApp", type: "MANUAL" }]), ["WhatsApp"]);
  });
  it("leaves the list alone when there is no inbound WhatsApp source (the demo workspace)", () => {
    assert.deepEqual(names([{ name: "Website", type: "WEBSITE" }, { name: "WhatsApp Enquiry", type: "WEBSITE" }]), ["Website", "WhatsApp Enquiry"]);
  });
});
