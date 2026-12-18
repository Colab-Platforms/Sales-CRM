import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readProviderStructure, sameStructure, staticParts, structureProblems, toProviderStructure } from "./whatsapp.template.structure.js";

const BODY = { type: "BODY", text: "Hello {{name}}, your order is ready." };
const s = (...components: unknown[]) => toProviderStructure(components);
const problems = (...components: unknown[]) => structureProblems(s(BODY, ...components), "UTILITY");
const buttons = (...b: unknown[]) => ({ type: "BUTTONS", buttons: b });

describe("template structure: parts that need nothing at send time are supported", () => {
  it("body only, static text header, static footer, quick-reply, phone and static link buttons", () => {
    assert.deepEqual(structureProblems(s(BODY), "UTILITY"), []);
    const all = [{ type: "HEADER", format: "TEXT", text: "Order update" }, { type: "FOOTER", text: "Reply STOP to opt out" }, buttons({ type: "QUICK_REPLY", text: "Thanks" }, { type: "PHONE_NUMBER", text: "Call us", phone_number: "+910000000000" }, { type: "URL", text: "Open site", url: "https://example.com/help" })];
    assert.deepEqual(problems(...all), []);
    assert.deepEqual(staticParts(s(BODY, ...all)), { header: "Order update", footer: "Reply STOP to opt out", buttons: ["Thanks", "Call us", "Open site"] });
  });

  it("compares structures regardless of stored key order, and notices a real change", () => {
    const a = s(BODY, buttons({ type: "URL", text: "Go", url: "https://x.test" }))!;
    const reordered = JSON.parse('{"components":[{"text":"Hello {{name}}, your order is ready.","type":"BODY"},{"buttons":[{"url":"https://x.test","text":"Go","type":"URL"}],"type":"BUTTONS"}],"version":1}');
    assert.equal(sameStructure(a, reordered), true);
    assert.equal(sameStructure(a, s(BODY, buttons({ type: "URL", text: "Go", url: "https://x.test/{{1}}" }))), false);
    assert.equal(sameStructure(null, a), false);
  });

  it("reads Meta's lower-case spellings too, and keeps no example values or media handles", () => {
    const stored = toProviderStructure([{ type: "header", format: "image", example: { header_handle: ["https://secret-media-link"] } }, { type: "body", text: "Hi there friend.", example: { body_text: [["Priya"]] } }])!;
    assert.deepEqual(stored.components.map((c) => [c.type, c.format]), [["HEADER", "IMAGE"], ["BODY", undefined]]);
    assert.doesNotMatch(JSON.stringify(stored), /secret-media-link|Priya/);
  });
});

describe("template structure: anything that needs a value is refused with the exact reason", () => {
  const cases: [string, unknown, RegExp][] = [
    ["text header variable", { type: "HEADER", format: "TEXT", text: "Report {{report_date}}" }, /text header contains a variable \(Report \{\{report_date\}\}\)/],
    ["numbered header variable", { type: "HEADER", format: "TEXT", text: "Order {{1}}" }, /text header contains a variable/],
    ["image header", { type: "HEADER", format: "IMAGE" }, /has an image header: a file must be attached/],
    ["video header", { type: "HEADER", format: "VIDEO" }, /has a video header/],
    ["document header", { type: "HEADER", format: "DOCUMENT" }, /has a document header/],
    ["location header", { type: "HEADER", format: "LOCATION" }, /location header/],
    ["unknown header", { type: "HEADER", format: "HOLOGRAM" }, /unsupported type \(HOLOGRAM\)/],
    ["footer variable", { type: "FOOTER", text: "Bye {{name}}" }, /footer contains a variable/],
    ["dynamic link button", buttons({ type: "URL", text: "Track", url: "https://example.com/t/{{1}}" }), /link button "Track" has a dynamic address \(https:\/\/example\.com\/t\/\{\{1\}\}\)/],
    ["link button without address", buttons({ type: "URL", text: "Track" }), /did not report the address/],
    ["copy code", buttons({ type: "COPY_CODE", text: "Copy" }), /copy-code button/],
    ["one-time password", buttons({ type: "OTP", text: "Code" }), /one-time-password button/],
    ["flow", buttons({ type: "FLOW", text: "Book" }), /WhatsApp Flow button/],
    ["catalogue", buttons({ type: "CATALOG", text: "View" }), /catalogue button/],
    ["multi product", buttons({ type: "MPM", text: "Items" }), /multi-product button/],
    ["unknown button", buttons({ type: "TELEPORT", text: "Go" }), /unsupported type \(TELEPORT\)/],
    ["empty button block", { type: "BUTTONS" }, /without any buttons/],
    ["carousel", { type: "CAROUSEL", cards: [] }, /does not support \(CAROUSEL\)/],
    ["limited time offer", { type: "LIMITED_TIME_OFFER" }, /does not support \(LIMITED_TIME_OFFER\)/],
  ];
  for (const [name, component, reason] of cases) {
    it(name, () => {
      const found = problems(component);
      assert.equal(found.length, 1, JSON.stringify(found));
      assert.match(found[0]!, reason);
    });
  }

  it("one supported and one unsupported part together: refused, and every unsupported part is named", () => {
    const found = problems({ type: "HEADER", format: "TEXT", text: "Static title" }, buttons({ type: "QUICK_REPLY", text: "Ok" }, { type: "URL", text: "Track", url: "https://x.test/{{1}}" }, { type: "FLOW", text: "Book" }));
    assert.equal(found.length, 2);
    assert.equal(problems({ type: "HEADER", format: "IMAGE" }, buttons({ type: "COPY_CODE" })).length, 2);
  });

  it("authentication templates, a missing body, and an unrecorded or unreadable structure are all refused (fail closed)", () => {
    assert.match(structureProblems(s(BODY), "AUTHENTICATION").join(" "), /authentication \(one-time password\)/);
    assert.match(structureProblems(s({ type: "FOOTER", text: "x" }), "UTILITY").join(" "), /exactly one message body/);
    for (const stored of [undefined, null, {}, { footer: "local only" }, { providerStructure: { version: 2, components: [] } }, { providerStructure: "x" }]) assert.equal(readProviderStructure(stored), null);
    assert.match(structureProblems(null, "UTILITY")[0]!, /has not recorded.*Press Sync from Meta/);
    assert.equal(toProviderStructure(undefined), null);
    assert.equal(toProviderStructure([]), null);
  });
});
