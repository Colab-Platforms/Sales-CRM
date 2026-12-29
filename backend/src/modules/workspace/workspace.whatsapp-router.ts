// Both sides of the CRM send from ONE WhatsApp number, so Meta delivers every reply and receipt to one webhook. This decides whose each one is. The first rule that matches wins:
//   1. it is already saved on one side (a repeated delivery)        -> that side
//   2. it answers, or taps a button on, a specific message           -> the side that sent that message
//   3. one side messaged this phone more recently                    -> that side (a message that failed to send does not count; a tie is main's)
//   4. only AI Adoption has this phone as a lead                     -> AI Adoption
//   5. anything else                                                 -> the main CRM, as before AI Adoption existed
// With AI Adoption off, everything is main and nothing is looked up. With it on, the main CRM is always asked first, so its own replies and receipts never depend on AI Adoption's database. When that
// database cannot answer, the error reaches the webhook processor, which retries the delivery (after 1 and 2 minutes); if it still cannot, the message goes to the main CRM rather than getting lost.
import { normalizeMobile } from "../../lib/leadIdentity.js";
import { logger } from "../../utils/logger.js";
import type { PrismaClient } from "../../../generated/prisma/client.js";
import { legacyMatchCandidates } from "../whatsapp/whatsapp.matching.js";
import type { NormalizedIncomingMessage, NormalizedStatusUpdate } from "../whatsapp/whatsapp.provider.js";
import { clientFor, isAiAdoptionEnabled } from "./workspace.clients.js";
import type { Workspace } from "./workspace.context.js";

const provider = "META"; // the shared number is Meta's; the older providers are only ever used by the main CRM

const has = async (db: PrismaClient, providerMessageId: string): Promise<boolean> =>
  (await db.whatsAppMessage.findUnique({ where: { provider_providerMessageId: { provider, providerMessageId } }, select: { id: true } })) !== null;

/** How many tries of a delivery wait for AI Adoption's database before the main CRM carries on without it. */
export const AI_ADOPTION_TRIES = 3;

async function orMainAtLast(attempt: number, ask: () => Promise<Workspace>): Promise<Workspace> {
  try {
    return await ask();
  } catch (error) {
    if (attempt < AI_ADOPTION_TRIES) throw error;
    logger.error("AI Adoption could not be asked about a WhatsApp delivery; it goes to the main CRM", error);
    return "main";
  }
}

async function lastMessagedAt(db: PrismaClient, phones: string[]): Promise<number> {
  const last = await db.whatsAppMessage.findFirst({ where: { direction: "OUTBOUND", status: { not: "FAILED" }, normalizedContact: { in: phones } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  return last?.createdAt.getTime() ?? 0;
}

const hasLead = async (db: PrismaClient, phones: string[]): Promise<boolean> => (await db.lead.findFirst({ where: { normalizedMobile: { in: phones } }, select: { id: true } })) !== null;

/** `attempt`: which try of this delivery it is, from 1. */
export async function workspaceForInbound(message: Pick<NormalizedIncomingMessage, "providerMessageId" | "from" | "replyToProviderMessageId">, attempt = 1): Promise<Workspace> {
  if (!isAiAdoptionEnabled()) return "main";
  const main = clientFor("main");
  const { providerMessageId, replyToProviderMessageId: answered } = message;
  if ((await has(main, providerMessageId)) || (answered && (await has(main, answered)))) return "main";

  return orMainAtLast(attempt, async () => {
    const ai = clientFor("ai_adoption");
    if ((await has(ai, providerMessageId)) || (answered && (await has(ai, answered)))) return "ai_adoption";

    const phone = normalizeMobile(message.from);
    if (!phone) return "main";
    const phones = legacyMatchCandidates(phone); // stored in several shapes over the years
    const [mainLast, aiLast] = await Promise.all([lastMessagedAt(main, phones), lastMessagedAt(ai, phones)]);
    if (mainLast || aiLast) return aiLast > mainLast ? "ai_adoption" : "main";
    const [mainLead, aiLead] = await Promise.all([hasLead(main, phones), hasLead(ai, phones)]);
    return aiLead && !mainLead ? "ai_adoption" : "main";
  });
}

/** A delivery / read receipt belongs to the side that sent the message. Unknown ids are main's: its daily reports track receipts without saving a message. */
export async function workspaceForStatus(update: Pick<NormalizedStatusUpdate, "providerMessageId">, attempt = 1): Promise<Workspace> {
  if (!isAiAdoptionEnabled() || (await has(clientFor("main"), update.providerMessageId))) return "main";
  return orMainAtLast(attempt, async () => ((await has(clientFor("ai_adoption"), update.providerMessageId)) ? "ai_adoption" : "main"));
}
