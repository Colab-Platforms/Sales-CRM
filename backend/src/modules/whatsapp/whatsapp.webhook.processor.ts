import type { NormalizedIncomingMessage, NormalizedStatusUpdate, WhatsAppProvider } from "./whatsapp.provider.js";
import { backoffMs, MAX_ATTEMPTS, type WebhookStore } from "./whatsapp.webhook.store.js";
import { userFacingReason } from "../../utils/publicErrors.js";

// Turns one stored delivery into database writes. Both parseIncomingWebhook and
// parseDeliveryStatusWebhook are always attempted: each only recognises its own payload shape and
// returns [] otherwise (see whatsapp.provider.ts's contract), so a delivery that is purely a
// message, purely a status update, or - for a provider that ever batches both - a mix of the two,
// is all handled the same way without needing to trust a topic/eventType label to route on.

export interface ProcessorDeps {
  store: WebhookStore;
  provider: WhatsAppProvider;
  persist: {
    /** `attempt`: which try of this delivery it is, from 1. */
    message(m: NormalizedIncomingMessage, attempt: number): Promise<void>;
    status(s: NormalizedStatusUpdate, attempt: number): Promise<void>;
  };
  now?: () => Date;
}

export type ProcessOutcome = "processed" | "ignored" | "retry" | "failed" | "skipped";

export async function processWhatsAppWebhookEvent(id: string, deps: ProcessorDeps): Promise<ProcessOutcome> {
  const now = deps.now ?? (() => new Date());
  const event = await deps.store.claim(id, now());
  if (!event) return "skipped";

  try {
    const messages = deps.provider.parseIncomingWebhook(event.payload);
    const statuses = deps.provider.parseDeliveryStatusWebhook(event.payload);

    for (const m of messages) await deps.persist.message(m, event.attempts);
    for (const s of statuses) await deps.persist.status(s, event.attempts);

    const handled = messages.length > 0 || statuses.length > 0;
    await deps.store.complete(id, handled ? "PROCESSED" : "IGNORED", now());
    return handled ? "processed" : "ignored";
  } catch (error) {
    const exhausted = event.attempts >= MAX_ATTEMPTS;
    const message = userFacingReason(error, "The event could not be processed (details are in the server log)");
    await deps.store.fail(id, message, exhausted ? null : new Date(now().getTime() + backoffMs(event.attempts)));
    return exhausted ? "failed" : "retry";
  }
}
