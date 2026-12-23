import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MARKETING_LIMIT_LABEL, isMarketingCategory, isMarketingLimitCode, marketingLimitReason, metaErrorCode } from "./whatsapp.marketing-limit.js";
import { isRateLimited } from "./whatsapp.lead-bulk.worker.js";

describe("Meta error 131049 helpers", () => {
  it("reads Meta's code from the error envelope, as a number or a string, and nothing else", () => {
    assert.equal(metaErrorCode({ error: { code: 131049, message: "x" } }), "131049");
    assert.equal(metaErrorCode({ error: { code: "131049" } }), "131049");
    for (const bad of [null, undefined, "text", 5, {}, { error: null }, { error: { message: "no code" } }, { error: { code: {} } }]) assert.equal(metaErrorCode(bad), null);
  });
  it("recognises only 131049", () => {
    assert.ok(isMarketingLimitCode("131049") && isMarketingLimitCode(131049));
    for (const other of ["131050", "130429", "131056", "", null, undefined]) assert.equal(isMarketingLimitCode(other as never), false);
  });
  it("is never mistaken for a rate limit, so it is not retried with a pause", () => {
    assert.equal(isRateLimited("Meta Cloud API rejected the template message (HTTP 400): (#131049) This message was not delivered to maintain healthy ecosystem engagement. \u2014 code 131049"), false);
  });
  it("the status text is the agreed label, followed by Meta's own words", () => {
    assert.equal(MARKETING_LIMIT_LABEL, "Not delivered \u2013 Meta marketing limit");
    assert.equal(marketingLimitReason(null), MARKETING_LIMIT_LABEL);
    assert.equal(marketingLimitReason(" code 131049 "), `${MARKETING_LIMIT_LABEL}: code 131049`);
  });
  it("only MARKETING templates are held back", () => {
    assert.ok(isMarketingCategory("MARKETING") && isMarketingCategory("marketing"));
    for (const c of ["UTILITY", "AUTHENTICATION", null, undefined]) assert.equal(isMarketingCategory(c), false);
  });
});
