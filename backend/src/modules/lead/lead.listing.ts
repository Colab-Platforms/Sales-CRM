import { ActivityType, LifecycleStage, Role } from "../../../generated/prisma/enums.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import type { AuthUser } from "@/middlewares/auth.js";
import { DISTRIBUTOR_INTERESTED_PAYLOAD } from "../whatsapp/whatsapp.distributor-constants.js";

// WHICH LEADS THE LEAD SECTION LISTS. One definition, used by the Leads list (lead.service.ts) and by the Reports' segment lead report, so the two cannot show different totals for the same segment.
//  - whose:        an Admin sees every lead, a manager the leads assigned to them, a salesperson the leads they own;
//  - which:        records at the LEAD stage (a converted lead becomes a CUSTOMER and leaves the list) ...
//  - never:        ... and no abandoned-cart records: those live in the Abandoned Leads queue, even once worked or recovered;
//  - always:       leads who tapped "I'm Interested" on WhatsApp, whatever their stage or cart.

export function leadListScope(user: Pick<AuthUser, "id" | "role">): Prisma.LeadWhereInput {
  if (user.role === Role.MANAGER) return { assignedManagerId: user.id };
  if (user.role === Role.SALESPERSON) return { ownerId: user.id };
  return {};
}

export function leadListEligibility(lifecycleStage: LifecycleStage = LifecycleStage.LEAD): { lifecycleStage: LifecycleStage; abandonments: Prisma.AbandonmentListRelationFilter } {
  return { lifecycleStage, abandonments: { none: {} } };
}

/** Leads who tapped "Yes, I'm Interested" on WhatsApp: the recorded activity, or (taps from before that was recorded) the stored button reply. Merely being sent the template does not count. */
export const WHATSAPP_INTERESTED: Prisma.LeadWhereInput = {
  OR: [
    { activities: { some: { type: ActivityType.WHATSAPP_DISTRIBUTOR_INTERESTED } } },
    { whatsAppMessages: { some: { direction: "INBOUND", interactive: { path: ["payload"], equals: DISTRIBUTOR_INTERESTED_PAYLOAD } } } },
  ],
};

/** What the Lead section lists by default. */
export const IN_LEAD_LIST: Prisma.LeadWhereInput = { OR: [leadListEligibility(), WHATSAPP_INTERESTED] };

/** The exact opposite of the default list: records the Lead section leaves out (converted to customer, or from an abandoned cart, and not interested on WhatsApp). */
export const NOT_IN_LEAD_LIST: Prisma.LeadWhereInput = { OR: [{ lifecycleStage: { not: LifecycleStage.LEAD } }, { abandonments: { some: {} } }], NOT: WHATSAPP_INTERESTED };
