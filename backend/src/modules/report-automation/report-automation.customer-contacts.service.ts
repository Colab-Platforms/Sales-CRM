import type { DbClient } from "@/lib/leadScope.js";
import { getLeadScope } from "@/lib/leadScope.js";
import { normalizeMobile } from "@/lib/leadIdentity.js";
import { prisma } from "@/lib/prisma.js";
import type { AuthUser } from "@/middlewares/auth.js";
import { ApiError } from "@/utils/apiError.js";
import { generateLeadNumber } from "@/utils/leadNumber.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { ActivityType, CustomerMessageStatus, Role } from "../../../generated/prisma/enums.js";
import { isValidRecipient } from "./report-automation.validators.js";
import { publicMessage } from "../../utils/publicErrors.js";

// SAVED CONTACTS for Customer Message. There is NO separate address book: a contact IS a CRM lead (the record the WhatsApp Inbox's "Create Contact" also makes), and "saved" means the lead belongs to one
// dedicated segment (the existing Segment / LeadSegment relation - no schema change). So a saved contact is reusable in every Customer Message, and removing it from the list never deletes the lead.
//
// The Daily Report's own recipient list (ReportRecipient) is only READ here, so those people can also be selected. It is deliberately not used to store contacts: every enabled entry on it receives the
// daily report, saving the report settings deletes entries that are not on the form, and it holds at most 10.
//
// Visibility is the CRM's own lead scope (Admin: all; Manager: their team). A Manager never creates or changes a CRM lead from here: a number that matches a lead of THEIR team is reused; every other number (new, another team's lead,
// unassigned) is kept as that Manager's PRIVATE recipient (CustomerMessageContact) with one identical answer, and no one else can list, select or send to it;
// removing a contact from the shared list stays Admin only. "Previously messaged" is the same lead scope applied to who has already been sent a Customer Message - never anyone outside the caller's team.

/** The segment is found by this fixed id first, so renaming it on the Segments page never loses the saved list. */
export const SAVED_CONTACTS_SEGMENT_ID = "c0c0c0c0-0000-4000-8000-00000000c0a1";
export const SAVED_CONTACTS_SEGMENT_NAME = "Customer Message Contacts";
export const SAVED_CONTACTS_LIMIT = 200;
const PREVIOUS_LIMIT = 100;
const PREVIOUS_PAGE = 300;
const PREVIOUS_MAX_PAGES = 10;

export interface SavedContact { id: string; name: string; phone: string }
export interface PrivateContact { id: string; name: string; phone: string }
export interface ReportContact { id: string; name: string; phone: string; dailyReportEnabled: boolean }

export const fullName = (l: { firstName: string; lastName: string | null }): string => `${l.firstName} ${l.lastName ?? ""}`.trim();

/** What a person typed -> the "+<country><number>" form Meta is given, or a clear reason. A bare 10-digit number is taken as Indian (+91), like everywhere else in the CRM. */
export function normalizeContactPhone(input: string): { phone: string } | { error: string } {
  const raw = input.trim();
  if (!raw) return { error: "Enter a WhatsApp number." };
  if (!/^\+?[\d\s\-().]+$/.test(raw)) return { error: "A WhatsApp number can contain only digits, spaces, dashes, brackets and a leading +." };
  const phone = normalizeMobile(raw);
  if (!phone || !isValidRecipient(phone)) return { error: "Enter a valid WhatsApp number with its country code, e.g. +919876543210 (an Indian number has exactly 10 digits after +91 and starts with 6-9)." };
  return { phone };
}

/** The ways the same number can already be stored on older lead rows (some predate the "+91..." normalisation). */
export function phoneVariants(phone: string): string[] {
  const digits = phone.slice(1);
  const out = new Set([phone, digits]);
  if (phone.startsWith("+91") && digits.length === 12) {
    const local = digits.slice(2);
    out.add(local);
    out.add(`0${local}`);
  }
  return [...out];
}

export interface CustomerContactDeps {
  db?: DbClient;
  leadScope?: (user: AuthUser) => Promise<Record<string, unknown>>;
}

export class CustomerContactService {
  private readonly db: DbClient;
  private readonly scope: (user: AuthUser) => Promise<Record<string, unknown>>;

  constructor(deps: CustomerContactDeps = {}) {
    this.db = deps.db ?? prisma;
    this.scope = deps.leadScope ?? ((u) => getLeadScope(u, this.db) as Promise<Record<string, unknown>>);
  }

  private assertAdmin(user: AuthUser): void {
    if (user.role !== Role.ADMIN) throw new ApiError("Only an Admin can remove saved contacts.", STATUS_CODES.FORBIDDEN);
  }

  private assertCanSave(user: AuthUser): void {
    if (user.role !== Role.ADMIN && user.role !== Role.MANAGER) throw new ApiError("Only an Admin or a Manager can add saved contacts.", STATUS_CODES.FORBIDDEN);
  }

  private async findSegment(db: DbClient) {
    return (await db.segment.findUnique({ where: { id: SAVED_CONTACTS_SEGMENT_ID }, select: { id: true } })) ?? (await db.segment.findUnique({ where: { nameKey: SAVED_CONTACTS_SEGMENT_NAME.toLowerCase() }, select: { id: true } }));
  }

  /** Created on first use. createMany + skipDuplicates: two first-time saves at once cannot fail on the unique key. isSystem = it cannot be deleted from the Segments page. */
  private async ensureSegment(db: DbClient, userId: string): Promise<string> {
    const existing = await this.findSegment(db);
    if (existing) return existing.id;
    await db.segment.createMany({ data: [{ id: SAVED_CONTACTS_SEGMENT_ID, name: SAVED_CONTACTS_SEGMENT_NAME, nameKey: SAVED_CONTACTS_SEGMENT_NAME.toLowerCase(), color: "#25d366", isSystem: true, createdById: userId }], skipDuplicates: true });
    const made = await this.findSegment(db);
    if (!made) throw new ApiError(publicMessage("The saved contacts list could not be created."), STATUS_CODES.SERVER_ERROR);
    return made.id;
  }

  /** The saved contacts the caller may see (their lead scope), newest first, plus the people on the caller's OWN daily report list (read only). */
  async list(user: AuthUser, search = "") {
    const term = search.trim();
    const digits = term.replace(/\D/g, "");
    const segment = await this.findSegment(this.db);
    let contacts: SavedContact[] = [];
    let total = 0;
    if (segment) {
      const where = {
        AND: [
          (await this.scope(user)) as never,
          { segments: { some: { segmentId: segment.id } } },
          ...(term ? [{ OR: [{ firstName: { contains: term, mode: "insensitive" as const } }, { lastName: { contains: term, mode: "insensitive" as const } }, ...(digits.length >= 3 ? [{ mobile: { contains: digits } }, { normalizedMobile: { contains: digits } }] : [])] }] : []),
        ],
      };
      total = await this.db.lead.count({ where });
      const rows = await this.db.lead.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: SAVED_CONTACTS_LIMIT, select: { id: true, firstName: true, lastName: true, mobile: true, normalizedMobile: true } });
      const seen = new Set<string>();
      contacts = rows.flatMap((l) => {
        const phone = normalizeMobile(l.mobile ?? l.normalizedMobile);
        if (!phone || !isValidRecipient(phone) || seen.has(phone)) return [];
        seen.add(phone);
        return [{ id: l.id, name: fullName(l), phone }];
      });
    }
    const own = await this.db.reportRecipient.findMany({ where: { automation: { ownerId: user.id } }, orderBy: [{ position: "asc" }, { createdAt: "asc" }], select: { id: true, name: true, phone: true, enabled: true } });
    const lower = term.toLowerCase();
    const reportRecipients: ReportContact[] = own
      .filter((r) => isValidRecipient(r.phone))
      .filter((r) => !term || (r.name ?? "").toLowerCase().includes(lower) || (digits.length >= 3 && r.phone.includes(digits)))
      .map((r) => ({ id: r.id, name: r.name?.trim() || r.phone, phone: r.phone, dailyReportEnabled: r.enabled }));
    // the caller's OWN private recipients (never anyone else's): numbers they chose to message that are not in their team
    const privateContacts: PrivateContact[] = (await this.db.customerMessageContact.findMany({ where: { ownerId: user.id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: SAVED_CONTACTS_LIMIT, select: { id: true, name: true, phone: true } }))
      .filter((c) => !term || c.name.toLowerCase().includes(lower) || (digits.length >= 3 && c.phone.includes(digits)));
    return { contacts, total, truncated: total > SAVED_CONTACTS_LIMIT, reportRecipients, privateContacts };
  }

  /**
   * Contacts that have already been sent a Customer Message, most recent first, one entry per phone number. The caller's LEAD SCOPE is applied in the database query that loads the people (Admin: all;
   * Manager: their team), so it never lists - and cannot be used to probe - anyone outside it, whoever sent the earlier message. It follows the team, not the sender: a newly created Manager sees their own
   * team's earlier contacts, and a Manager never sees another team's. Only messages Meta accepted count (SENT / DELIVERED / READ). A recipient typed from the Daily report list has no CRM contact, so it is not listed here.
   */
  async previouslyMessaged(user: AuthUser, search = "", limit = PREVIOUS_LIMIT) {
    const term = search.trim();
    const digits = term.replace(/\D/g, "");
    const scope = (await this.scope(user)) as never;
    const found = new Map<string, { id: string; name: string; phone: string; lastMessagedAt: Date }>();
    const sent = { in: [CustomerMessageStatus.SENT, CustomerMessageStatus.DELIVERED, CustomerMessageStatus.READ] };
    for (let page = 0; page < PREVIOUS_MAX_PAGES && found.size < limit; page += 1) {
      // distinct people (by lead), newest message first, a page at a time; the scope check below decides who is shown
      const groups = await this.db.customerMessageRecipient.groupBy({ by: ["leadId"], where: { leadId: { not: null }, status: sent }, _max: { sentAt: true }, orderBy: [{ _max: { sentAt: "desc" } }, { leadId: "asc" }], skip: page * PREVIOUS_PAGE, take: PREVIOUS_PAGE });
      if (groups.length === 0) break;
      const when = new Map(groups.map((g) => [g.leadId as string, g._max.sentAt ?? new Date(0)]));
      const leads = await this.db.lead.findMany({
        where: { AND: [scope, { id: { in: [...when.keys()] } }, ...(term ? [{ OR: [{ firstName: { contains: term, mode: "insensitive" as const } }, { lastName: { contains: term, mode: "insensitive" as const } }, ...(digits.length >= 3 ? [{ mobile: { contains: digits } }, { normalizedMobile: { contains: digits } }] : [])] }] : [])] },
        select: { id: true, firstName: true, lastName: true, mobile: true, normalizedMobile: true },
      });
      for (const l of leads.sort((a, b) => (when.get(b.id)!.getTime() - when.get(a.id)!.getTime()))) {
        const phone = normalizeMobile(l.mobile ?? l.normalizedMobile);
        if (!phone || !isValidRecipient(phone)) continue;
        const prior = found.get(phone);
        // one entry per number: the same number on two leads is one contact (the one messaged most recently)
        if (!prior || prior.lastMessagedAt < when.get(l.id)!) found.set(phone, { id: l.id, name: fullName(l), phone, lastMessagedAt: when.get(l.id)! });
      }
    }
    return [...found.values()].sort((a, b) => b.lastMessagedAt.getTime() - a.lastMessagedAt.getTime()).slice(0, limit);
  }

  /**
   * Add Contact (Admin or Manager). One record per phone number:
   *   - the number is already a saved contact                -> 409, naming it;
   *   - the number already belongs to a CRM lead             -> that lead is added to the saved list; NO second record is made and its name is not changed;
   *   - otherwise                                            -> a new CRM lead is created (unassigned) and saved.
   * A per-number advisory lock makes two simultaneous adds of one number take turns.
   */
  async add(user: AuthUser, input: { name: string; phone: string }): Promise<{ outcome: "CREATED" | "SAVED_EXISTING" | "SAVED_PRIVATE"; contact: SavedContact }> {
    this.assertCanSave(user);
    const name = input.name.trim().replace(/\s+/g, " ");
    if (!name) throw new ApiError("Enter the contact's name.", STATUS_CODES.BAD_REQUEST);
    if (name.length > 100) throw new ApiError("The name can be at most 100 characters.", STATUS_CODES.BAD_REQUEST);
    const normalized = normalizeContactPhone(input.phone);
    if ("error" in normalized) throw new ApiError(normalized.error, STATUS_CODES.BAD_REQUEST);
    const { phone } = normalized;

    return this.inTransaction(async (db) => {
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`customer-contact:${phone}`}))`;
      const segmentId = await this.ensureSegment(db, user.id);
      const variants = phoneVariants(phone);
      const matches = await db.lead.findMany({ where: { OR: [{ normalizedMobile: { in: variants } }, { mobile: { in: variants } }] }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, firstName: true, lastName: true, segments: { where: { segmentId }, select: { segmentId: true } } } });
      // An Admin sees every lead. A Manager only matches within their own team: a number that exists only OUTSIDE it is treated like any other non-team number (kept privately, below) and never named.
      const isAdmin = user.role === Role.ADMIN;
      const visibleIds = isAdmin || matches.length === 0 ? null : new Set((await db.lead.findMany({ where: { AND: [(await this.scope(user)) as never, { id: { in: matches.map((m) => m.id) } }] }, select: { id: true } })).map((l) => l.id));
      const visible = visibleIds ? matches.filter((m) => visibleIds.has(m.id)) : matches;
      // A Manager NEVER creates or changes a CRM lead here. Every number that is not already one of THEIR team's contacts - brand new, another team's lead, an unassigned record - is kept as their private Customer Message
      // recipient, and answers exactly the same way, so the answer cannot reveal whether the number exists elsewhere in the CRM. (Only a number that matches a lead they may already see is reused, below.)
      if (!isAdmin && visible.length === 0) return this.keepPrivately(db, user, name, phone);
      const saved = visible.find((m) => m.segments.length > 0);
      if (saved) throw new ApiError(`This number is already a saved contact: ${fullName(saved)} (${phone}).`, STATUS_CODES.CONFLICT);
      const existing = visible[0];
      if (existing) {
        await db.leadSegment.createMany({ data: [{ leadId: existing.id, segmentId, addedById: user.id }], skipDuplicates: true });
        return { outcome: "SAVED_EXISTING" as const, contact: { id: existing.id, name: fullName(existing), phone } };
      }
      // Admin only from here: a new CRM contact (unassigned), exactly as before
      const space = name.indexOf(" ");
      const firstName = space > 0 ? name.slice(0, space) : name;
      const lastName = space > 0 ? name.slice(space + 1) : null;
      const lead = await db.lead.create({ data: { leadNumber: generateLeadNumber(), firstName, lastName, mobile: phone, normalizedMobile: phone }, select: { id: true } });
      await db.activity.create({ data: { leadId: lead.id, actorId: user.id, type: ActivityType.LEAD_CREATED, title: "Lead created", description: "Added as a saved contact from Customer Message" } });
      await db.leadSegment.create({ data: { leadId: lead.id, segmentId, addedById: user.id } });
      return { outcome: "CREATED" as const, contact: { id: lead.id, name, phone } };
    });
  }

  /** The Manager's private recipient for this number (one per owner and number: a second add of the same number is refused, naming only their own saved entry). A Manager only - an Admin adds real CRM contacts. */
  private async keepPrivately(db: DbClient, user: AuthUser, name: string, phone: string): Promise<{ outcome: "SAVED_PRIVATE"; contact: SavedContact }> {
    if (user.role !== Role.MANAGER) throw new ApiError("This number is already in the CRM outside your access, so it cannot be added here.", STATUS_CODES.FORBIDDEN);
    const mine = await db.customerMessageContact.findUnique({ where: { ownerId_phone: { ownerId: user.id, phone } }, select: { name: true } });
    if (mine) throw new ApiError(`This number is already in your saved contacts: ${mine.name} (${phone}).`, STATUS_CODES.CONFLICT);
    const made = await db.customerMessageContact.create({ data: { ownerId: user.id, name, phone }, select: { id: true } });
    return { outcome: "SAVED_PRIVATE" as const, contact: { id: made.id, name, phone } };
  }

  /** Remove one of the caller's OWN private recipients. Someone else's id is simply "not found". */
  async removePrivate(user: AuthUser, id: string): Promise<{ removed: true }> {
    const gone = await this.db.customerMessageContact.deleteMany({ where: { id, ownerId: user.id } });
    if (gone.count === 0) throw new ApiError("This contact is not in your saved contacts.", STATUS_CODES.NOT_FOUND);
    return { removed: true };
  }

  /** Save an existing CRM contact (picked from the CRM search) to the list. Never creates a record; saving twice is harmless. */
  async saveExisting(user: AuthUser, leadId: string): Promise<{ contact: SavedContact; alreadySaved: boolean }> {
    this.assertCanSave(user);
    return this.inTransaction(async (db) => {
      const lead = await db.lead.findFirst({ where: { AND: [(await this.scope(user)) as never, { id: leadId }] }, select: { id: true, firstName: true, lastName: true, mobile: true } });
      if (!lead) throw new ApiError("Contact not found", STATUS_CODES.NOT_FOUND);
      const normalized = normalizeContactPhone(lead.mobile ?? "");
      if ("error" in normalized) throw new ApiError(`${fullName(lead)} has no valid WhatsApp number.`, STATUS_CODES.BAD_REQUEST);
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`customer-contact:${normalized.phone}`}))`;
      const segmentId = await this.ensureSegment(db, user.id);
      const variants = phoneVariants(normalized.phone);
      const other = await db.lead.findFirst({ where: { id: { not: lead.id }, segments: { some: { segmentId } }, OR: [{ normalizedMobile: { in: variants } }, { mobile: { in: variants } }] }, select: { firstName: true, lastName: true } });
      if (other) throw new ApiError(user.role === Role.ADMIN ? `This number is already a saved contact: ${fullName(other)} (${normalized.phone}).` : "This number is already a saved contact.", STATUS_CODES.CONFLICT);
      const added = await db.leadSegment.createMany({ data: [{ leadId: lead.id, segmentId, addedById: user.id }], skipDuplicates: true });
      return { contact: { id: lead.id, name: fullName(lead), phone: normalized.phone }, alreadySaved: added.count === 0 };
    });
  }

  /** Remove from the saved list only. The CRM lead, its history and past Customer Messages are not touched. */
  async remove(user: AuthUser, leadId: string): Promise<{ removed: true }> {
    this.assertAdmin(user);
    const segment = await this.findSegment(this.db);
    const gone = segment ? await this.db.leadSegment.deleteMany({ where: { segmentId: segment.id, leadId } }) : { count: 0 };
    if (gone.count === 0) throw new ApiError("This contact is not on the saved list.", STATUS_CODES.NOT_FOUND);
    return { removed: true };
  }

  private async inTransaction<T>(fn: (db: DbClient) => Promise<T>): Promise<T> {
    const client = this.db as DbClient & { $transaction?: (f: (tx: DbClient) => Promise<T>, o?: { timeout?: number; maxWait?: number }) => Promise<T> };
    // already inside a transaction (tests): use it
    return typeof client.$transaction === "function" ? client.$transaction(fn, { timeout: 20_000, maxWait: 10_000 }) : fn(client);
  }
}
