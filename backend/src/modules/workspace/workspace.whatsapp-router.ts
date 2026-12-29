// Both sides of the CRM send from ONE WhatsApp number, so Meta delivers every reply and receipt to one webhook. This decides whose each one is. The first rule that matches wins:
//   1. it is already saved on one side (a repeated delivery)        -> that side
//   2. it answers, or taps a button on, a specific message           -> the side that sent that message
//   3. one side messaged this phone more recently                    -> that side (a message that failed to send does not count; a tie is main's)
//   4. only AI Adoption has this phone as a lead                     -> AI Adoption
//   5. anything else                                                 -> the main CRM, as before AI Adoption existed
// With AI Adoption off, everything is main and nothing is looked up. With it on, a failed lookup is NOT guessed around: the error reaches the webhook processor, which retries the delivery later.
import { normalizeMobile } from "../../lib/leadIdentity.js";
import type { PrismaClient } from "../../../generated/prisma/client.js";
import { legacyMatchCandidates } from "../whatsapp/whatsapp.matching.js";
import type { NormalizedIncomingMessage, NormalizedStatusUpdate } from "../whatsapp/whatsapp.provider.js";
import { clientFor, isAiAdoptionEnabled } from "./workspace.clients.js";
import type { Workspace } from "./workspace.context.js";

const provider = "META"; // the shared number is Meta's; the older providers are only ever used by the main CRM

const has = async (db: PrismaClient, providerMessageId: string): Promise<boolean> =>
  (await db.whatsAppMessage.findUnique({ where: { provider_providerMessageId: { provider, providerMessageId } }, select: { id: true } })) !== null;

/** The side that has this message id, or null when neither (or, which cannot normally happen, both) does. */
async function sideWithMessage(providerMessageId: string): Promise<Workspace | null> {
  const [inMain, inAi] = await Promise.all([has(clientFor("main"), providerMessageId), has(clientFor("ai_adoption"), providerMessageId)]);
  return inMain === inAi ? null : inAi ? "ai_adoption" : "main";
}

async function lastMessagedAt(db: PrismaClient, phones: string[]): Promise<number> {
  const last = await db.whatsAppMessage.findFirst({ where: { direction: "OUTBOUND", status: { not: "FAILED" }, normalizedContact: { in: phones } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  return last?.createdAt.getTime() ?? 0;
}

const hasLead = async (db: PrismaClient, phones: string[]): Promise<boolean> => (await db.lead.findFirst({ where: { normalizedMobile: { in: phones } }, select: { id: true } })) !== null;

export async function workspaceForInbound(message: Pick<NormalizedIncomingMessage, "providerMessageId" | "from" | "replyToProviderMessageId">): Promise<Workspace> {
  if (!isAiAdoptionEnabled()) return "main";

  const known = await sideWithMessage(message.providerMessageId);
  if (known) return known;
  const answered = message.replyToProviderMessageId ? await sideWithMessage(message.replyToProviderMessageId) : null;
  if (answered) return answered;

  const phone = normalizeMobile(message.from);
  if (!phone) return "main";
  const phones = legacyMatchCandidates(phone); // stored in several shapes over the years
  const main = clientFor("main");
  const ai = clientFor("ai_adoption");
  const [mainLast, aiLast] = await Promise.all([lastMessagedAt(main, phones), lastMessagedAt(ai, phones)]);
  if (mainLast || aiLast) return aiLast > mainLast ? "ai_adoption" : "main";
  const [mainLead, aiLead] = await Promise.all([hasLead(main, phones), hasLead(ai, phones)]);
  return aiLead && !mainLead ? "ai_adoption" : "main";
}

/** A delivery / read receipt belongs to the side that sent the message. Unknown ids are main's: its daily reports track receipts without saving a message. */
export async function workspaceForStatus(update: Pick<NormalizedStatusUpdate, "providerMessageId">): Promise<Workspace> {
  return isAiAdoptionEnabled() && (await has(clientFor("ai_adoption"), update.providerMessageId)) ? "ai_adoption" : "main";
}
