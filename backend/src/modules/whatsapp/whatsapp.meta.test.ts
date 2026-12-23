import "dotenv/config"; // requireRole below pulls in @/lib/jwt.js, which reads JWT_SECRET at module load - same convention as @/lib/prisma.js
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { decryptJson, encryptJson } from "@/utils/crypto.js";
import { requireRole } from "@/middlewares/auth.js";
import { ApiError } from "@/utils/apiError.js";
import { Role } from "../../../generated/prisma/enums.js";
import { resolveMetaWebhookChallenge, verifyMetaSignature } from "./whatsapp.hmac.js";
import { MetaCloudApiProvider, type MetaCloudApiCredentials } from "./whatsapp.meta.provider.js";
import { WhatsAppSendError } from "./whatsapp.provider.js";
import { handleWhatsAppWebhook } from "./whatsapp.webhook.handler.js";
import { processWhatsAppWebhookEvent } from "./whatsapp.webhook.processor.js";
import { LEASE_MS, MAX_ATTEMPTS, type StoredEvent, type WebhookStore } from "./whatsapp.webhook.store.js";

// Same in-memory WebhookStore fixture whatsapp.test.ts uses for AiSensy/Gupshup - duplicated here
// rather than imported/shared, matching that file's own convention (it is not exported either).
function memoryStore() {
  interface Row {
    id: string;
    eventType: string;
    externalEventId: string;
    payload: unknown;
    status: "RECEIVED" | "PROCESSING" | "PROCESSED" | "FAILED" | "IGNORED";
    attempts: number;
    nextAttemptAt: Date | null;
    receivedAt: Date;
  }
  const rows: Row[] = [];
  const store: WebhookStore = {
    async record({ eventType, externalEventId, payload, ignored }) {
      const existing = rows.find((r) => r.externalEventId === externalEventId);
      if (existing) return { id: existing.id, duplicate: true };
      const row: Row = { id: `evt-${rows.length + 1}`, eventType, externalEventId, payload, status: ignored ? "IGNORED" : "RECEIVED", attempts: 0, nextAttemptAt: null, receivedAt: new Date() };
      rows.push(row);
      return { id: row.id, duplicate: false };
    },
    async claim(id, now) {
      const row = rows.find((r) => r.id === id);
      const claimable = row && (row.status === "RECEIVED" || ((row.status === "FAILED" || row.status === "PROCESSING") && row.nextAttemptAt !== null && row.nextAttemptAt <= now));
      if (!row || !claimable) return null;
      row.status = "PROCESSING";
      row.attempts += 1;
      row.nextAttemptAt = new Date(now.getTime() + LEASE_MS);
      return { id: row.id, eventType: row.eventType, payload: row.payload, attempts: row.attempts } satisfies StoredEvent;
    },
    async complete(id, status) {
      const row = rows.find((r) => r.id === id)!;
      row.status = status;
      row.nextAttemptAt = null;
    },
    async fail(id, _message, nextAttemptAt) {
      const row = rows.find((r) => r.id === id)!;
      row.status = "FAILED";
      row.nextAttemptAt = nextAttemptAt;
    },
    async due(now, limit) {
      return rows
        .filter((r) => (r.status === "RECEIVED" && r.receivedAt.getTime() <= now.getTime() - 30_000)
          || (r.status === "FAILED" && r.nextAttemptAt !== null && r.nextAttemptAt <= now && r.attempts < MAX_ATTEMPTS)
          || (r.status === "PROCESSING" && r.nextAttemptAt !== null && r.nextAttemptAt <= now))
        .slice(0, limit)
        .map((r) => r.id);
    },
  };
  return { store, rows };
}

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const credentials = (): MetaCloudApiCredentials => ({
  phoneNumberId: "1234567890",
  businessAccountId: "9876543210",
  accessToken: "EAA-super-secret-token",
  appSecret: "app-secret",
  verifyToken: "verify-me",
  graphApiVersion: "v21.0",
});

// ==== HMAC / signature verification ====

describe("verifyMetaSignature", () => {
  it("accepts a correctly computed X-Hub-Signature-256 and rejects a tampered body, wrong secret, or missing header", () => {
    const body = Buffer.from(JSON.stringify({ a: 1 }));
    const good = `sha256=${createHmac("sha256", "app-secret").update(body).digest("hex")}`;
    assert.equal(verifyMetaSignature(body, good, "app-secret"), true);
    assert.equal(verifyMetaSignature(body, good, "wrong-secret"), false);
    assert.equal(verifyMetaSignature(Buffer.from(JSON.stringify({ a: 2 })), good, "app-secret"), false);
    assert.equal(verifyMetaSignature(body, undefined, "app-secret"), false);
    assert.equal(verifyMetaSignature(body, "not-prefixed-hex", "app-secret"), false);
  });
});

describe("resolveMetaWebhookChallenge (GET verification handshake)", () => {
  it("echoes the challenge only when mode=subscribe and the verify token matches", () => {
    const result = resolveMetaWebhookChallenge({ mode: "subscribe", verifyToken: "verify-me", challenge: "chal-123" }, "verify-me");
    assert.equal(result, "chal-123");
  });

  it("returns null (403) for a wrong verify token, without leaking why", () => {
    assert.equal(resolveMetaWebhookChallenge({ mode: "subscribe", verifyToken: "wrong", challenge: "chal-123" }, "verify-me"), null);
  });

  it("returns null when there is no active/decryptable config", () => {
    assert.equal(resolveMetaWebhookChallenge({ mode: "subscribe", verifyToken: "verify-me", challenge: "chal-123" }, null), null);
  });

  it("returns null for a non-subscribe mode or a missing challenge", () => {
    assert.equal(resolveMetaWebhookChallenge({ mode: "unsubscribe", verifyToken: "verify-me", challenge: "c" }, "verify-me"), null);
    assert.equal(resolveMetaWebhookChallenge({ mode: "subscribe", verifyToken: "verify-me", challenge: undefined }, "verify-me"), null);
  });
});

// ==== Encryption round-trip (WhatsAppConfig credentials use the same shared crypto.ts as Source) ====

describe("WhatsApp Cloud API config credential encryption", () => {
  const KEY = Buffer.alloc(32, 7).toString("base64");

  it("round-trips accessToken/appSecret/verifyToken through encryptJson/decryptJson", () => {
    process.env.INTEGRATION_ENCRYPTION_KEY = KEY;
    const secret = { accessToken: "EAA-token", appSecret: "app-secret", verifyToken: "verify-me" };
    const encrypted = encryptJson(secret);
    assert.equal(typeof encrypted, "string");
    assert.doesNotMatch(encrypted, /EAA-token/);
    const decrypted = decryptJson<typeof secret>(encrypted);
    assert.deepEqual(decrypted, secret);
  });

  it("throws (never returns a plausible-looking wrong value) when decrypted with the wrong key", () => {
    process.env.INTEGRATION_ENCRYPTION_KEY = KEY;
    const encrypted = encryptJson({ accessToken: "a", appSecret: "b", verifyToken: "c" });
    process.env.INTEGRATION_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    assert.throws(() => decryptJson(encrypted));
    process.env.INTEGRATION_ENCRYPTION_KEY = KEY;
  });

  it("throws when the key is missing or not a valid 32-byte base64 value", () => {
    delete process.env.INTEGRATION_ENCRYPTION_KEY;
    assert.throws(() => encryptJson({ a: 1 }));
    process.env.INTEGRATION_ENCRYPTION_KEY = "not-base64-32-bytes";
    assert.throws(() => encryptJson({ a: 1 }));
    process.env.INTEGRATION_ENCRYPTION_KEY = KEY;
  });
});

// ==== MetaCloudApiProvider ====

describe("MetaCloudApiProvider", () => {
  it("sends a text message with the documented Graph API shape and Bearer auth", async () => {
    let captured: { url: string; init: RequestInit } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      captured = { url: String(url), init };
      return jsonResponse(200, { messages: [{ id: "wamid.OUT1" }] });
    }) as typeof fetch;

    const provider = new MetaCloudApiProvider(credentials(), { fetchImpl });
    const result = await provider.sendText({ to: "+919876543210", body: "Hello" });

    assert.equal(result.providerMessageId, "wamid.OUT1");
    assert.ok(captured);
    const c = captured as unknown as { url: string; init: RequestInit };
    assert.equal(c.url, "https://graph.facebook.com/v21.0/1234567890/messages");
    assert.equal((c.init.headers as Record<string, string>).Authorization, "Bearer EAA-super-secret-token");
    const body = JSON.parse(c.init.body as string);
    assert.equal(body.messaging_product, "whatsapp");
    assert.equal(body.type, "text");
    assert.equal(body.text.body, "Hello");
  });

  it("sends a template message with positional body parameters", async () => {
    let captured: any = null;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      captured = JSON.parse(init.body as string);
      return jsonResponse(200, { messages: [{ id: "wamid.OUT2" }] });
    }) as typeof fetch;
    await new MetaCloudApiProvider(credentials(), { fetchImpl }).sendTemplateMessage({ to: "+91", templateName: "order_update", params: ["Ravi", "SHP-1"] });
    assert.equal(captured.template.name, "order_update");
    assert.deepEqual(captured.template.components, [{ type: "body", parameters: [{ type: "text", text: "Ravi" }, { type: "text", text: "SHP-1" }] }]);
  });

  // Every template this CRM submits to Meta uses parameter_format: "named" (whatsapp.template.meta-payload.ts) -
  // sending it positional-only is exactly the real-world HTTP 400 this fixes.
  it("sends named body parameters when paramNames is given, matching how this CRM's own templates are created", async () => {
    let captured: any = null;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      captured = JSON.parse(init.body as string);
      return jsonResponse(200, { messages: [{ id: "wamid.OUT3" }] });
    }) as typeof fetch;
    await new MetaCloudApiProvider(credentials(), { fetchImpl }).sendTemplateMessage({
      to: "+91",
      templateName: "webinar_registration_confirmation",
      params: ["Vishwa", "AyushWellness Webinar", "28 Sep 2026", "7:00 PM IST"],
      paramNames: ["customer_name", "webinar_name", "webinar_date", "webinar_time"],
    });
    assert.deepEqual(captured.template.components, [
      {
        type: "body",
        parameters: [
          { type: "text", parameter_name: "customer_name", text: "Vishwa" },
          { type: "text", parameter_name: "webinar_name", text: "AyushWellness Webinar" },
          { type: "text", parameter_name: "webinar_date", text: "28 Sep 2026" },
          { type: "text", parameter_name: "webinar_time", text: "7:00 PM IST" },
        ],
      },
    ]);
  });

  it("throws WhatsAppSendError on a non-2xx, non-retryable response without crashing, and surfaces Meta's real error detail", async () => {
    const fetchImpl = (async () => jsonResponse(400, { error: { message: "bad recipient", code: 100, error_subcode: 33 } })) as typeof fetch;
    const provider = new MetaCloudApiProvider(credentials(), { fetchImpl });
    await assert.rejects(() => provider.sendText({ to: "+91", body: "hi" }), (e: unknown) => e instanceof WhatsAppSendError && /bad recipient/.test(e.message) && /code 100/.test(e.message) && /subcode 33/.test(e.message));
  });

  it("never includes the access token or Authorization header in a thrown error's message", async () => {
    const fetchImpl = (async () => jsonResponse(400, { error: { message: "Invalid parameter" } })) as typeof fetch;
    const provider = new MetaCloudApiProvider(credentials(), { fetchImpl });
    await assert.rejects(() => provider.sendText({ to: "+91", body: "hi" }), (e: unknown) => e instanceof WhatsAppSendError && !e.message.includes("EAA-super-secret-token") && !e.message.includes("Bearer"));
  });

  it("throws WhatsAppSendError when the network call itself fails on every attempt", async () => {
    const fetchImpl = (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch;
    const provider = new MetaCloudApiProvider(credentials(), { fetchImpl });
    await assert.rejects(() => provider.sendText({ to: "+91", body: "hi" }), WhatsAppSendError);
  });

  it("retries once on a 429/5xx and succeeds if the retry works", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return calls === 1 ? jsonResponse(503, { error: "overloaded" }) : jsonResponse(200, { messages: [{ id: "wamid.RETRY" }] });
    }) as typeof fetch;
    const result = await new MetaCloudApiProvider(credentials(), { fetchImpl }).sendText({ to: "+91", body: "hi" });
    assert.equal(calls, 2);
    assert.equal(result.providerMessageId, "wamid.RETRY");
  });

  it("noRetry makes exactly ONE attempt (a retry of an accepted send would deliver the message twice) and flags a timeout / 5xx as ambiguous, a 4xx as a definite refusal", async () => {
    const send = (fetchImpl: typeof fetch, noRetry: boolean) => new MetaCloudApiProvider(credentials(), { fetchImpl }).sendTemplateMessage({ to: "+91", templateName: "t", params: [], noRetry });
    let calls = 0;
    const overloaded = (async () => { calls += 1; return jsonResponse(503, { error: "overloaded" }); }) as typeof fetch;
    await assert.rejects(() => send(overloaded, true), (e: unknown) => e instanceof WhatsAppSendError && e.ambiguous === true);
    assert.equal(calls, 1, "no automatic second request");
    calls = 0;
    const timeout = (async () => { calls += 1; throw new Error("The operation was aborted due to timeout"); }) as unknown as typeof fetch;
    await assert.rejects(() => send(timeout, true), (e: unknown) => e instanceof WhatsAppSendError && e.ambiguous === true && /Could not reach/.test(e.message));
    assert.equal(calls, 1);
    calls = 0;
    const refused = (async () => { calls += 1; return jsonResponse(400, { error: { message: "bad recipient" } }); }) as typeof fetch;
    await assert.rejects(() => send(refused, true), (e: unknown) => e instanceof WhatsAppSendError && e.ambiguous === false);
    assert.equal(calls, 1);
    // the default (other callers) is unchanged: one retry
    calls = 0;
    const flaky = (async () => { calls += 1; return calls === 1 ? jsonResponse(503, { error: "x" }) : jsonResponse(200, { messages: [{ id: "wamid.OK" }] }); }) as typeof fetch;
    assert.equal((await send(flaky, false)).providerMessageId, "wamid.OK");
    assert.equal(calls, 2);
  });

  it("never includes the access token in a thrown error's message", async () => {
    const fetchImpl = (async () => jsonResponse(401, { error: "invalid token" })) as typeof fetch;
    const provider = new MetaCloudApiProvider(credentials(), { fetchImpl });
    try {
      await provider.sendText({ to: "+91", body: "hi" });
      assert.fail("expected a throw");
    } catch (error) {
      assert.ok(error instanceof WhatsAppSendError);
      assert.doesNotMatch(error.message, /EAA-super-secret-token/);
    }
  });

  it("verifies its webhook with the configured app secret via X-Hub-Signature-256", () => {
    const provider = new MetaCloudApiProvider(credentials());
    const body = Buffer.from(JSON.stringify({ a: 1 }));
    const good = `sha256=${createHmac("sha256", "app-secret").update(body).digest("hex")}`;
    assert.equal(provider.verifyWebhook({ rawBody: body, headers: { "x-hub-signature-256": good } }), true);
    assert.equal(provider.verifyWebhook({ rawBody: body, headers: { "x-hub-signature-256": "sha256=wrong" } }), false);
    assert.equal(provider.verifyWebhook({ rawBody: body, headers: {} }), false);
  });

  const metaEnvelope = (value: Record<string, unknown>) => ({ entry: [{ changes: [{ value }] }] });

  it("parses an inbound text message in the Meta Cloud API envelope", () => {
    const provider = new MetaCloudApiProvider(credentials());
    const payload = metaEnvelope({
      metadata: { display_phone_number: "919876500000" },
      messages: [{ id: "wamid.IN1", from: "919876543210", type: "text", text: { body: "Hi there" }, timestamp: "1700000000" }],
    });
    assert.deepEqual(provider.parseIncomingWebhook(payload), [{ providerMessageId: "wamid.IN1", from: "919876543210", to: "919876500000", messageType: "TEXT", text: "Hi there", timestamp: new Date(1700000000 * 1000), replyToProviderMessageId: null, media: null, interactive: null }]);
  });

  // Part 1 (WhatsApp Inbox reply association): Meta's documented `context.id` - present only when
  // the customer actually tapped "reply" on a specific earlier message. Read verbatim, never guessed.
  it("carries the real reply reference (context.id) when the customer replied to a specific message", () => {
    const provider = new MetaCloudApiProvider(credentials());
    const payload = metaEnvelope({
      metadata: { display_phone_number: "919876500000" },
      messages: [{ id: "wamid.IN2", from: "919876543210", type: "text", text: { body: "Yess" }, timestamp: "1700000000", context: { from: "919876500000", id: "wamid.OUT1" } }],
    });
    const [message] = provider.parseIncomingWebhook(payload);
    assert.equal(message?.replyToProviderMessageId, "wamid.OUT1");
  });

  it("leaves replyToProviderMessageId null when the inbound message carries no context at all (the common case)", () => {
    const provider = new MetaCloudApiProvider(credentials());
    const payload = metaEnvelope({
      metadata: { display_phone_number: "919876500000" },
      messages: [{ id: "wamid.IN3", from: "919876543210", type: "text", text: { body: "Hello" }, timestamp: "1700000000" }],
    });
    const [message] = provider.parseIncomingWebhook(payload);
    assert.equal(message?.replyToProviderMessageId, null);
  });

  it("parses a delivery status update, mapping the documented status values", () => {
    const provider = new MetaCloudApiProvider(credentials());
    const payload = metaEnvelope({ statuses: [{ id: "wamid.IN1", status: "read", timestamp: "1700000000" }] });
    assert.deepEqual(provider.parseDeliveryStatusWebhook(payload), [{ providerMessageId: "wamid.IN1", status: "READ", timestamp: new Date(1700000000 * 1000), errorCode: undefined, errorMessage: undefined }]);
  });

  it("returns [] rather than throwing for a shape it does not recognise", () => {
    const provider = new MetaCloudApiProvider(credentials());
    assert.deepEqual(provider.parseIncomingWebhook({ unexpected: true }), []);
    assert.deepEqual(provider.parseIncomingWebhook(null), []);
    assert.deepEqual(provider.parseDeliveryStatusWebhook("not an object"), []);
  });

  // Regression: a real delivery-status failure ("hello_world" accepted by Meta's synchronous POST,
  // then failed asynchronously via this webhook) previously surfaced only the short `title` -
  // "Business eligibility payment issue" - and silently discarded `error_data.details`, the numeric
  // `code`, and `href`, which is where Meta actually explains what to fix. Captured live against a
  // real WABA whose billing/currency was not configured (Meta error 131042).
  it("surfaces the FULL actionable detail from a delivery-status error (code, details, href) - not just the short title", () => {
    const provider = new MetaCloudApiProvider(credentials());
    const payload = metaEnvelope({
      statuses: [
        {
          id: "wamid.FAILED1",
          status: "failed",
          timestamp: "1790661877",
          errors: [
            {
              code: 131042,
              href: "https://business.facebook.com/billing_hub/accounts/details/?business_id=123&asset_id=456&wizard_name=CHANGE_COUNTRY_CURRENCY&account_type=whatsapp-business-account",
              title: "Business eligibility payment issue",
              message: "Business eligibility payment issue",
              error_data: { details: "Message failed to send because your WhatsApp Business account currency is not configured. Visit https://business.facebook.com/billing_hub to resolve this issue." },
            },
          ],
        },
      ],
    });
    const [update] = provider.parseDeliveryStatusWebhook(payload);
    assert.equal(update?.providerMessageId, "wamid.FAILED1");
    assert.equal(update?.status, "FAILED");
    assert.equal(update?.errorCode, "131042");
    assert.match(update?.errorMessage ?? "", /Business eligibility payment issue/);
    assert.match(update?.errorMessage ?? "", /currency is not configured/, "error_data.details must not be dropped - it's the only actionable part of the message");
    assert.match(update?.errorMessage ?? "", /code 131042/);
    assert.match(update?.errorMessage ?? "", /billing_hub/, "the href Meta gives to actually resolve it must not be dropped either");
  });

  it("does not duplicate the detail when title and error_data.details are identical", () => {
    const provider = new MetaCloudApiProvider(credentials());
    const payload = metaEnvelope({
      statuses: [{ id: "wamid.FAILED2", status: "failed", timestamp: "1700000000", errors: [{ code: 131053, title: "Media upload error", error_data: { details: "Media upload error" } }] }],
    });
    const [update] = provider.parseDeliveryStatusWebhook(payload);
    assert.equal((update?.errorMessage?.match(/Media upload error/g) ?? []).length, 1);
  });
});

// ==== Webhook handler, wired to a real MetaCloudApiProvider - idempotency/duplicate coverage ====

describe("Meta WhatsApp Cloud API webhook handler", () => {
  const provider = new MetaCloudApiProvider(credentials());
  const sign = (body: string) => `sha256=${createHmac("sha256", "app-secret").update(Buffer.from(body)).digest("hex")}`;
  const BODY = JSON.stringify({ entry: [{ changes: [{ value: { statuses: [{ id: "wamid.1", status: "sent", timestamp: "1" }] } }] }] });

  const setup = () => {
    const { store, rows } = memoryStore();
    const scheduled: string[] = [];
    const handle = (rawBody: string, headers: Record<string, string> = { "x-hub-signature-256": sign(rawBody) }) =>
      handleWhatsAppWebhook({ rawBody: Buffer.from(rawBody), headers }, { provider, store, schedule: (id) => void scheduled.push(id) });
    return { handle, rows, scheduled };
  };

  it("acknowledges, records, and schedules a validly signed delivery", async () => {
    const { handle, rows, scheduled } = setup();
    const res = await handle(BODY);
    assert.deepEqual(res, { status: 200, message: "Received" });
    assert.equal(rows.length, 1);
    assert.deepEqual(scheduled, ["evt-1"]);
  });

  it("refuses an invalid X-Hub-Signature-256 without recording anything", async () => {
    const { handle, rows } = setup();
    const res = await handle(BODY, { "x-hub-signature-256": "sha256=wrong" });
    assert.equal(res.status, 401);
    assert.equal(rows.length, 0);
  });

  it("never processes the same WhatsApp message/delivery twice - duplicate body is deduplicated", async () => {
    const { handle, rows, scheduled } = setup();
    await handle(BODY);
    const again = await handle(BODY);
    assert.deepEqual(again, { status: 200, message: "Duplicate delivery ignored" });
    assert.equal(rows.length, 1);
    assert.equal(scheduled.length, 1);
  });

  it("persists an incoming message end to end via the real parser", async () => {
    const { store, rows } = memoryStore();
    const incomingBody = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: "wamid.IN9", from: "9198", type: "text", text: { body: "hi" }, timestamp: "1" }] } }] }] });
    const { id: eventId } = await store.record({ eventType: "webhook", externalEventId: "x", payload: JSON.parse(incomingBody) });
    const persisted: unknown[] = [];
    const outcome = await processWhatsAppWebhookEvent(eventId, {
      store,
      provider,
      persist: { message: async (m) => void persisted.push(m), status: async () => {} },
    });
    assert.equal(outcome, "processed");
    assert.equal(persisted.length, 1);
    assert.equal(rows[0].status, "PROCESSED");
  });
});

// ==== RBAC: config routes are admin-only ====

describe("WhatsApp Cloud config RBAC", () => {
  const call = (role: Role | null) => {
    const req: any = role ? { user: { id: "u1", role, email: "a@b.com" } } : {};
    let forwarded: any;
    const next = (err?: unknown) => { forwarded = err; };
    requireRole(Role.ADMIN)(req, {} as any, next);
    return forwarded;
  };

  it("rejects a non-admin (or unauthenticated) request with 403", () => {
    assert.ok(call(Role.SALESPERSON) instanceof ApiError);
    assert.equal((call(Role.SALESPERSON) as ApiError).statusCode, 403);
    assert.ok(call(null) instanceof ApiError);
  });

  it("allows an authenticated admin request through", () => {
    assert.equal(call(Role.ADMIN), undefined);
  });
});
