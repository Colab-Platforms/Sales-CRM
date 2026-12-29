import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { consentKeyword } from "./whatsapp.opt-out.js";

describe("which WhatsApp replies are an opt-out", () => {
  for (const text of ["STOP", " stop ", "Stop.", "STOP!!", "unsubscribe", "Stop promotions", "stop  promotions"]) it(`"${text}" opts out`, () => assert.equal(consentKeyword(text), "OPTED_OUT"));
  for (const text of ["START", "start."]) it(`"${text}" opts back in`, () => assert.equal(consentKeyword(text), "OPTED_IN"));
  for (const text of ["please stop calling me at night", "non-stop", "stop?? why", "when do you start", "", "...", null, undefined]) it(`${JSON.stringify(text)} is an ordinary message`, () => assert.equal(consentKeyword(text), null));
});
