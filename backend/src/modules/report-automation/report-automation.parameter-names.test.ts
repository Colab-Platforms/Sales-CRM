// Meta rejects a named parameter longer than 20 characters ("parameter_name must be at most 20 characters long" - code 100, seen on a real send). Checked before a template is submitted AND before any send.
// Meta is a fake fetch: nothing leaves this process.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_PARAMETER_NAME_LENGTH, overlongParameterNames, parameterNameProblems } from "../whatsapp/whatsapp.template.variables.js";
import { buildMetaTemplatePayload } from "../whatsapp/whatsapp.template.meta-payload.js";
import { MetaCloudApiProvider } from "../whatsapp/whatsapp.meta.provider.js";
import { WhatsAppSendError } from "../whatsapp/whatsapp.provider.js";
import { fieldsForTemplate, payloadParams, resolveValues } from "./report-automation.customer-message.template.js";
import * as reportMetrics from "./report-automation.template-metrics.js";

const SALES = ["report_date", "total_order_count", "shopify_orders", "shopify_revenue", "other_orders", "other_revenue", "telecaller_orders", "telecaller_revenue", "cod_revenue", "prepaid_revenue", "total_revenue"];
const BODY = `Daily sales report: ${SALES.map((v) => `the ${v.replaceAll("_", " ")} figure is {{${v}}}`).join(", ")} today.`;

const fakeProvider = (sent: unknown[]) =>
  new MetaCloudApiProvider({ accessToken: "EAA-test", appSecret: "s", verifyToken: "v", phoneNumberId: "1", businessAccountId: "2", graphApiVersion: "v21.0" } as never, {
    fetchImpl: (async (_url: unknown, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ messages: [{ id: "wamid.X" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch,
  });

describe("Meta parameter-name length", () => {
  it("accepts up to 20 characters and rejects 21 or more, naming the variable and its length", () => {
    assert.equal(MAX_PARAMETER_NAME_LENGTH, 20);
    assert.deepEqual(parameterNameProblems(["a".repeat(20), "x"]), []);
    assert.equal(parameterNameProblems(["a".repeat(21)]).length, 1);
    assert.deepEqual(overlongParameterNames(["other_platforms_orders", "other_platforms_revenue", "other_orders", "other_revenue"]), [{ name: "other_platforms_orders", length: 22 }, { name: "other_platforms_revenue", length: 23 }]);
    const [orders, revenue] = parameterNameProblems(["other_platforms_orders", "other_platforms_revenue"]);
    assert.match(orders!, /\{\{other_platforms_orders\}\} is 22 characters long; Meta allows at most 20/);
    assert.match(revenue!, /\{\{other_platforms_revenue\}\} is 23 characters long/);
    assert.match(orders!, /in Meta too/);
    assert.equal(reportMetrics.overlongParameterNames, overlongParameterNames, "the daily report uses the very same check");
  });

  it("every Daily Sales Report name is within the limit", () => {
    assert.deepEqual(parameterNameProblems(SALES), []);
  });

  it("blocks SUBMISSION to Meta and names the invalid variables", () => {
    const names = ["report_date", "other_platforms_orders"];
    const r = buildMetaTemplatePayload({ name: "t", category: "UTILITY", language: "en", body: "Report for {{report_date}} shows {{other_platforms_orders}} orders from other places.", variables: names, components: { bodyExamples: { report_date: "1 Dec", other_platforms_orders: "4" } } });
    assert.equal(r.payload, null);
    assert.match(r.errors.join(" "), /other_platforms_orders\}\} is 22 characters/);
    assert.doesNotMatch(r.errors.join(" "), /\{\{report_date\}\} is/);
  });

  it("blocks a SEND before any request, as a definite (not uncertain) refusal", async () => {
    const sent: unknown[] = [];
    await assert.rejects(
      () => fakeProvider(sent).sendTemplateMessage({ to: "+919876500001", templateName: "old", params: ["1", "2"], paramNames: ["report_date", "other_platforms_revenue"], languageCode: "en" }),
      (e: unknown) => e instanceof WhatsAppSendError && e.ambiguous === false && /other_platforms_revenue\}\} is 23 characters/.test(e.message) && /Nothing was sent/.test(e.message),
    );
    assert.equal(sent.length, 0, "Meta was never called");
  });

  it("sends the Daily Sales Report with the exact names, in order, each carrying its own value - whatever order the values were typed in", async () => {
    const fields = fieldsForTemplate({ body: BODY, variables: SALES });
    assert.deepEqual(fields.map((f) => f.name), SALES);
    assert.deepEqual(fields.map((f) => f.label), ["Report Date", "Total Order Count", "Shopify Orders", "Shopify Revenue", "Other Platforms Orders", "Other Platforms Revenue", "Telecaller Orders", "Telecaller Revenue", "COD Revenue", "Prepaid Revenue", "Total Revenue"]);
    const typed = Object.fromEntries([...SALES].reverse().map((n) => [n, `value-of-${n}`]));
    const { params, paramNames } = payloadParams(resolveValues(fields, typed).values);
    const sent: any[] = [];
    await fakeProvider(sent).sendTemplateMessage({ to: "+919876500001", templateName: "daily_sales_report", params, paramNames, languageCode: "en" });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].template.components[0].parameters, SALES.map((n) => ({ type: "text", parameter_name: n, text: `value-of-${n}` })));
  });

  it("positional parameters (no names) are unaffected", async () => {
    const sent: unknown[] = [];
    await fakeProvider(sent).sendTemplateMessage({ to: "+919876500001", templateName: "t", params: ["a"], languageCode: "en" });
    assert.equal(sent.length, 1);
  });
});
