import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DIGITAL_GROWTH_TEMPLATE_NAME, FLOW_DEMO, FLOW_REGISTRATION, matchQuickReplyFlow, offerButtonPayload, parseDemoDetails, QUICK_REPLY_FLOWS } from "./whatsapp.quickreply-flows.js";
import { quickReplyPayloads } from "./whatsapp.messaging.service.js";

const tap = (text: string | null, payload: string | null) => ({ kind: "BUTTON_REPLY" as const, text, payload });

describe("quick-reply flow mapping", () => {
  it("maps each button to exactly its own approved template name", () => {
    assert.deepEqual(QUICK_REPLY_FLOWS.map((f) => [f.label, f.replyTemplateName, f.selection]), [
      ["Register to Confirm", "registration_confirmation", "Registration Interested"],
      ["Book a Free Demo", "free_demo_confirmation", "Demo Requested"],
    ]);
  });

  it("recognises a tap by its payload, on any reply", () => {
    assert.equal(matchQuickReplyFlow(tap("Register to Confirm", "REGISTER_TO_CONFIRM"))?.flow, FLOW_REGISTRATION);
    assert.equal(matchQuickReplyFlow(tap("Book a Free Demo", "BOOK_FREE_DEMO"))?.flow, FLOW_DEMO);
  });

  it("recognises a tap by label (Meta returns the label when no payload was sent) only as a reply to the offer template", () => {
    assert.equal(matchQuickReplyFlow(tap("Book a Free Demo", "Book a Free Demo"), DIGITAL_GROWTH_TEMPLATE_NAME)?.flow, FLOW_DEMO);
    assert.equal(matchQuickReplyFlow(tap("Register to Confirm", null), DIGITAL_GROWTH_TEMPLATE_NAME)?.flow, FLOW_REGISTRATION);
    assert.equal(matchQuickReplyFlow(tap("Book a Free Demo", "Book a Free Demo"), "some_other_template"), null);
    assert.equal(matchQuickReplyFlow(tap("Book a Free Demo", "Book a Free Demo"), null), null);
  });

  it("never matches an unrelated button, a conflicting payload, or nothing", () => {
    assert.equal(matchQuickReplyFlow(tap("Yes, I'm Interested", "DISTRIBUTOR_INTERESTED"), DIGITAL_GROWTH_TEMPLATE_NAME), null);
    assert.equal(matchQuickReplyFlow(tap("Book a Free Demo", "REGISTER_TO_CONFIRM"))?.flow, FLOW_REGISTRATION); // the payload is authoritative: still exactly one flow
    assert.equal(matchQuickReplyFlow(tap("Book a Free Demo", "SOMETHING_ELSE"), DIGITAL_GROWTH_TEMPLATE_NAME), null);
    assert.equal(matchQuickReplyFlow(null), null);
  });

  it("sends the right payload with each offer button, and none for other templates", () => {
    assert.equal(offerButtonPayload(DIGITAL_GROWTH_TEMPLATE_NAME, "Register to Confirm"), "REGISTER_TO_CONFIRM");
    assert.equal(offerButtonPayload(DIGITAL_GROWTH_TEMPLATE_NAME, "Book a Free Demo"), "BOOK_FREE_DEMO");
    assert.equal(offerButtonPayload(DIGITAL_GROWTH_TEMPLATE_NAME, "Other"), null);
    assert.equal(offerButtonPayload("other_template", "Book a Free Demo"), null);
    const components = { buttons: [{ type: "QUICK_REPLY", text: "Register to Confirm" }, { type: "QUICK_REPLY", text: "Book a Free Demo" }] };
    assert.deepEqual(quickReplyPayloads(components, DIGITAL_GROWTH_TEMPLATE_NAME), [{ index: 0, payload: "REGISTER_TO_CONFIRM" }, { index: 1, payload: "BOOK_FREE_DEMO" }]);
    assert.deepEqual(quickReplyPayloads(components, "other_template"), []);
  });
});

describe("demo details parsing", () => {
  it("reads a name and a mobile number in common shapes", () => {
    assert.deepEqual(parseDemoDetails("Ravi Kumar 9876543210"), { name: "Ravi Kumar", contact: "9876543210" });
    assert.deepEqual(parseDemoDetails("Name: Ravi Kumar\nContact: +91 98765 43210"), { name: "Ravi Kumar", contact: "9876543210" });
    assert.deepEqual(parseDemoDetails("My name is Asha, mobile number 09876543210"), { name: "Asha", contact: "9876543210" });
    assert.deepEqual(parseDemoDetails("919876543210"), { name: null, contact: "9876543210" });
    // the way the confirmation message asks for it: "1 Your Name, 2 Contact Number"
    assert.deepEqual(parseDemoDetails("1. Ravi Kumar\n2. 9876543210"), { name: "Ravi Kumar", contact: "9876543210" });
    assert.deepEqual(parseDemoDetails("1) Asha Rao\n2) +91 98765 43210"), { name: "Asha Rao", contact: "9876543210" });
    assert.deepEqual(parseDemoDetails("1️⃣ Ravi Kumar\n2️⃣ 9876543210"), { name: "Ravi Kumar", contact: "9876543210" });
    assert.deepEqual(parseDemoDetails("1 - Meena\n2 - 9123456780"), { name: "Meena", contact: "9123456780" });
  });

  it("is not fooled by replies without a valid mobile number", () => {
    assert.equal(parseDemoDetails("ok thanks"), null);
    assert.equal(parseDemoDetails("Ravi Kumar"), null);
    assert.equal(parseDemoDetails("call me on 12345"), null);
    assert.equal(parseDemoDetails("1234567890"), null); // not a mobile (must start 6-9)
    assert.equal(parseDemoDetails(null), null);
  });
});
