import { prisma } from "@/lib/prisma.js";
import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { Role, UserStatus } from "../../../generated/prisma/enums.js";
import { isSectionKey, sectionCatalog } from "@/lib/sectionAccess.js";

// Team Lead access, the Admin side: which extra Admin Panel sections a telecaller holds. The grant is enforced per request in middlewares/auth.ts (lib/sectionAccess.ts); this only stores it.
// Route-gated to ADMIN (not HR): handing out access is itself a sensitive Admin action.

export interface SectionAccessView {
  userId: string;
  name: string;
  sections: string[];
}

async function salespersonOrThrow(id: string) {
  const user = await prisma.user.findUnique({ where: { id }, select: { id: true, name: true, role: true, status: true } });
  if (!user || user.role !== Role.SALESPERSON || user.status === UserStatus.DELETED) throw new ApiError("Salesperson not found", STATUS_CODES.NOT_FOUND);
  return user;
}

export const getSectionCatalog = () => sectionCatalog();

export async function getSectionAccess(userId: string): Promise<SectionAccessView> {
  const user = await salespersonOrThrow(userId);
  const rows = await prisma.userSectionAccess.findMany({ where: { userId }, select: { section: true }, orderBy: { section: "asc" } });
  return { userId, name: user.name, sections: rows.map((r) => r.section) };
}

/**
 * Replaces the telecaller's granted sections with exactly `sections` (an empty list revokes everything). Unknown sections are refused whole - nothing is stored. Sections that stay keep their
 * row (and who granted them and when); only the difference is written, in one transaction. The telecaller's role, password, leads and own pages are not touched, and the change applies on their next request.
 */
export async function setSectionAccess(actorId: string, userId: string, sections: readonly string[]): Promise<SectionAccessView> {
  const user = await salespersonOrThrow(userId);
  const wanted = [...new Set(sections)];
  const unknown = wanted.filter((s) => !isSectionKey(s));
  if (unknown.length > 0) throw new ApiError(`Unknown section: ${unknown.join(", ")}`, STATUS_CODES.BAD_REQUEST);

  await prisma.$transaction(async (tx) => {
    await tx.userSectionAccess.deleteMany({ where: { userId, section: { notIn: wanted } } });
    await tx.userSectionAccess.createMany({ data: wanted.map((section) => ({ userId, section, grantedById: actorId })), skipDuplicates: true });
  });
  return { userId, name: user.name, sections: [...wanted].sort() };
}
