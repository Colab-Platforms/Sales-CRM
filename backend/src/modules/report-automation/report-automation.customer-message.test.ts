import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkVariablePlacement, fieldsForTemplate, payloadParams, renderMessage, resolveValues, valueProblem, variableLabel } from "./report-automation.customer-message.template.js";
import { buildMetaTemplatePayload } from "../whatsapp/whatsapp.template.meta-payload.js";

const SALES_VARS = ["report_date", "total_order_count", "shopify_orders", "shopify_revenue", "other_orders", "other_revenue", "telecaller_orders", "telecaller_revenue", "cod_revenue", "prepaid_revenue", "total_revenue"];

describe("customer message: variable placement (what Meta rejected before)", () => {
  it("warns about a variable at the start, at the end, side by side, or with too little text around", () => {
    assert.deepEqual(checkVariablePlacement("{{name}}, your order is ready for pickup today.").map((i) => i.code), ["STARTS_WITH_VARIABLE"]);
    assert.deepEqual(checkVariablePlacement("Your order total is {{amount}}").map((i) => i.code), ["ENDS_WITH_VARIABLE"]);
    assert.ok(checkVariablePlacement("Report for {{a}}{{b}} is ready now.").some((i) => i.code === "ADJACENT_VARIABLES"));
    assert.ok(checkVariablePlacement("{{a}} {{b}} {{c}}").length >= 2);
    assert.ok(checkVariablePlacement("Hi {{a}} {{b}} {{c}} {{d}} ok").some((i) => i.code === "NO_SURROUNDING_TEXT"));
  });

  it("accepts variables surrounded by meaningful text, and bodies without variables", () => {
    assert.deepEqual(checkVariablePlacement("Hello, your order {{order_number}} ships on {{ship_date}}. Thank you for shopping with us."), []);
    assert.deepEqual(checkVariablePlacement("Hello {{name}}, thanks."), [], "a full stop or other text after the last variable is enough");
    assert.deepEqual(checkVariablePlacement("Thanks for shopping with us!"), []);
    assert.deepEqual(checkVariablePlacement("  Daily report for {{report_date}} is attached.  "), []);
  });

  it("blocks submission to Meta (before any request) and lists the placement problems after the existing checks", () => {
    const base = { name: "t", category: "UTILITY", language: "en", components: { bodyExamples: { name: "Priya" } } };
    const bad = buildMetaTemplatePayload({ ...base, body: "{{name}} your order is ready", variables: ["name"] });
    assert.equal(bad.payload, null);
    assert.match(bad.errors.join(" "), /starts with a variable/);
    const good = buildMetaTemplatePayload({ ...base, body: "Hello {{name}}, your order is ready for pickup.", variables: ["name"] });
    assert.ok(good.payload);
  });
});

describe("customer message: fields, labels and order", () => {
  it("labels the Daily Sales Report fields exactly, in the template's own order, and any other name readably", () => {
    const body = SALES_VARS.map((v) => `{{${v}}}`).join(" and ");
    assert.deepEqual(fieldsForTemplate({ body, variables: SALES_VARS }).map((f) => f.label), ["Report Date", "Total Order Count", "Shopify Orders", "Shopify Revenue", "Other Platforms Orders", "Other Platforms Revenue", "Telecaller Orders", "Telecaller Revenue", "COD Revenue", "Prepaid Revenue", "Total Revenue"]);
    assert.equal(variableLabel("customer_name"), "Customer Name");
    assert.equal(variableLabel("2"), "Variable 2");
    // a template whose stored variables are missing falls back to the body, in order of first appearance, without duplicates
    assert.deepEqual(fieldsForTemplate({ body: "Hi {{b}} and {{a}} and {{b}} again, bye.", variables: null }).map((f) => f.name), ["b", "a"]);
    // stored as objects ({ name })
    assert.deepEqual(fieldsForTemplate({ body: "x", variables: [{ name: "one" }, { name: "two" }] }).map((f) => f.name), ["one", "two"]);
  });

  it("keeps the payload in the template's variable order whatever order the values were typed in", () => {
    const fields = fieldsForTemplate({ body: "Hi {{first}} {{second}} {{third}} bye", variables: ["first", "second", "third"] });
    const typedBackwards = { third: "3", second: "2", first: "1" };
    const r = resolveValues(fields, typedBackwards);
    assert.equal(r.ok, true);
    assert.deepEqual(payloadParams(r.values), { params: ["1", "2", "3"], paramNames: ["first", "second", "third"] });
    assert.equal(renderMessage("Hi {{first}}, then {{second}} and {{third}} bye", r.values), "Hi 1, then 2 and 3 bye");
    assert.equal(renderMessage("Hi {{ first }} and {{unknown}}", r.values), "Hi 1 and {{unknown}}", "spaces inside braces are accepted; an unknown placeholder is left visible");
  });
});

describe("customer message: values", () => {
  it("requires every value and refuses what WhatsApp refuses inside a template parameter", () => {
    assert.match(valueProblem("Total Revenue", "")!, /Total Revenue is required/);
    assert.match(valueProblem("Total Revenue", "   ")!, /required/);
    assert.match(valueProblem("Note", "a\nb")!, /new line/);
    assert.match(valueProblem("Note", "a\tb")!, /new line or tab/);
    assert.match(valueProblem("Note", "a    b")!, /four or more spaces/);
    assert.match(valueProblem("Note", "x".repeat(1025))!, /too long/);
    assert.equal(valueProblem("Total Revenue", "₹1,46,500.50"), null);
    const fields = fieldsForTemplate({ body: "Hi {{a}} and {{b}} bye", variables: ["a", "b"] });
    const r = resolveValues(fields, { a: "ok", c: "extra" });
    assert.equal(r.ok, false);
    assert.deepEqual(r.errors, ["B is required.", "Not a field of this template: c."]);
    assert.equal(resolveValues(fields, { a: 5, b: "x" }).values[0]!.value, "5", "a number typed into a field is accepted as text");
  });
});
