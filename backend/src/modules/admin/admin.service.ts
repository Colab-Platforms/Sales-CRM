import { prisma } from "@/lib/prisma.js";
import { hashPassword } from "@/lib/password.js";
import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { logger } from "@/utils/logger.js";
import { Role, UserStatus, GroupStatus } from "../../../generated/prisma/enums.js";
import type {
  CreateManagerBody,
  CreateSalespersonBody,
  UpdateManagerBody,
  UpdateSalespersonBody,
  CreateHrBody,
  CreateAdminBody,
  UpdateAdminBody,
  CreateRecruiterBody,
  UpdateRecruiterBody,
  CreateGroupBody,
  UpdateGroupBody,
  AddSalespersonBody,
  AddExistingMemberBody,
} from "./admin.types.js";
import { assertUsernameFreeOnOtherSide } from "@modules/workspace/workspace.users.js";

function toPublicUser(user: { id: string; name: string; username: string; phone: string | null; role: string; status: string }) {
  return { id: user.id, name: user.name, username: user.username, phone: user.phone, role: user.role, status: user.status };
}

/**
 * A changed username must be free. An unchanged one is a no-op (never a conflict with itself). The id, role, password and sessions are untouched: the user row is updated in place, and sessions
 * identify the user by id. The unique index is the final guard against a race, so a clash caught there is reported the same way.
 */
async function usernameChange(id: string, requested: string | undefined, current: string): Promise<string | undefined> {
  if (requested === undefined || requested === current) return undefined;
  const taken = await prisma.user.findFirst({ where: { username: requested, id: { not: id } }, select: { id: true } });
  if (taken) throw new ApiError("Username already in use", STATUS_CODES.CONFLICT);
  await assertUsernameFreeOnOtherSide(requested);
  return requested;
}

const uniqueViolation = (error: unknown) => typeof error === "object" && error !== null && (error as { code?: string }).code === "P2002";

class AdminService {
  async createManager(data: CreateManagerBody) {
    const existing = await prisma.user.findUnique({ where: { username: data.username } });
    if (existing) {
      throw new ApiError("Username already in use", STATUS_CODES.CONFLICT);
    }
    await assertUsernameFreeOnOtherSide(data.username);

    const passwordHash = await hashPassword(data.password);

    const manager = await prisma.user.create({
      data: {
        name: data.name,
        username: data.username,
        phone: data.phone,
        passwordHash,
        role: Role.MANAGER,
        status: UserStatus.ACTIVE,
      },
    });

    return toPublicUser(manager);
  }

  /**
   * Soft delete (Admin only, route-gated). Per user: status DELETED + deleted_at, username rewritten to deleted_<id8>_<original> (frees the name, unique by id), email and password cleared, every refresh token revoked.
   * The row and all its foreign keys stay, so leads, orders, calls, messages and reports keep their history. Protected users are refused up front with a reason and never touch the database;
   * everyone else is deleted in ONE transaction, so a database failure deletes nobody.
   */
  async deleteUsers(actorId: string, ids: string[]) {
    const unique = [...new Set(ids)];
    const refused: Array<{ id: string; name: string | null; role: string | null; reason: string }> = [];
    const deleted: Array<{ id: string; name: string; role: string }> = [];
    await prisma.$transaction(
      async (tx) => {
        const users = await tx.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, username: true, role: true, status: true } });
        const byId = new Map(users.map((u) => [u.id, u]));
        let eligible: typeof users = [];
        for (const id of unique) {
          const u = byId.get(id);
          if (!u) refused.push({ id, name: null, role: null, reason: "User not found" });
          else if (u.status === UserStatus.DELETED) refused.push({ id, name: u.name, role: u.role, reason: "Already deleted" });
          else if (u.id === actorId) refused.push({ id, name: u.name, role: u.role, reason: "You cannot delete your own account" });
          else eligible.push(u);
        }
        const refuse = (u: (typeof users)[number], reason: string) => refused.push({ id: u.id, name: u.name, role: u.role, reason });

        const activeAdmins = await tx.user.count({ where: { role: Role.ADMIN, status: UserStatus.ACTIVE } });
        const adminTargets = eligible.filter((u) => u.role === Role.ADMIN && u.status === UserStatus.ACTIVE);
        if (adminTargets.length > 0 && activeAdmins - adminTargets.length < 1) {
          for (const u of adminTargets) refuse(u, "Cannot delete the last active Admin");
          eligible = eligible.filter((u) => !adminTargets.includes(u));
        }

        // A Manager with an active team is refused unless the whole team is being deleted in this same request.
        const going = new Set(eligible.map((u) => u.id));
        for (const u of eligible.filter((x) => x.role === Role.MANAGER)) {
          const reports = await tx.user.findMany({ where: { reportingManagerId: u.id, status: UserStatus.ACTIVE }, select: { id: true } });
          const members = await tx.groupMember.findMany({ where: { isActive: true, group: { managerId: u.id, status: GroupStatus.ACTIVE }, user: { status: UserStatus.ACTIVE } }, select: { userId: true } });
          const team = new Set([...reports.map((r) => r.id), ...members.map((m) => m.userId)]);
          team.delete(u.id);
          if ([...team].some((id) => !going.has(id))) {
            refuse(u, "Has active team members or direct reports. Reassign their team first");
            going.delete(u.id);
          }
        }
        eligible = eligible.filter((u) => going.has(u.id));

        const now = new Date();
        for (const u of eligible) {
          await tx.user.update({ where: { id: u.id }, data: { status: UserStatus.DELETED, deletedAt: now, username: `deleted_${u.id.slice(0, 8)}_${u.username}`.slice(0, 50), email: null, passwordHash: null } });
          await tx.refreshToken.updateMany({ where: { userId: u.id, revokedAt: null }, data: { revokedAt: now } });
          deleted.push({ id: u.id, name: u.name, role: u.role });
        }
      },
      { timeout: 30000 },
    );
    logger.info(`[admin] users soft-deleted by ${actorId}: deleted=${deleted.map((d) => d.id).join(",") || "-"} refused=${refused.length}`);
    return { deleted, refused };
  }

  async listManagers() {
    const managers = await prisma.user.findMany({
      where: { role: Role.MANAGER, status: { not: UserStatus.DELETED } },
      orderBy: { createdAt: "desc" },
    });
    return managers.map(toPublicUser);
  }

  private async getManagerOrThrow(id: string) {
    const manager = await prisma.user.findUnique({ where: { id } });
    if (!manager || manager.role !== Role.MANAGER || manager.status === UserStatus.DELETED) {
      throw new ApiError("Manager not found", STATUS_CODES.NOT_FOUND);
    }
    return manager;
  }

  async getManagerById(id: string) {
    const manager = await this.getManagerOrThrow(id);
    return toPublicUser(manager);
  }

  async updateManager(id: string, data: UpdateManagerBody) {
    const existing = await this.getManagerOrThrow(id);
    const username = await usernameChange(id, data.username, existing.username);

    try {
      const manager = await prisma.user.update({
        where: { id },
        data: {
          name: data.name,
          phone: data.phone,
          status: data.status,
          ...(username !== undefined ? { username } : {}),
        },
      });
      return toPublicUser(manager);
    } catch (error) {
      if (uniqueViolation(error)) throw new ApiError("Username already in use", STATUS_CODES.CONFLICT);
      throw error;
    }
  }

  async deactivateManager(id: string) {
    await this.getManagerOrThrow(id);

    const manager = await prisma.user.update({
      where: { id },
      data: { status: UserStatus.INACTIVE },
    });

    return toPublicUser(manager);
  }

  async resetManagerPassword(id: string, password: string) {
    await this.getManagerOrThrow(id);

    const passwordHash = await hashPassword(password);
    const manager = await prisma.user.update({
      where: { id },
      data: { passwordHash },
    });

    return toPublicUser(manager);
  }

  // Admin picks the reporting manager up front — from that point on, only that
  // manager (not every manager) can see this salesperson or add them to a team.
  async createSalesperson(adminId: string, data: CreateSalespersonBody) {
    const manager = await this.getManagerOrThrow(data.reportingManagerId);
    if (manager.status !== UserStatus.ACTIVE) {
      throw new ApiError("Reporting manager is not active", STATUS_CODES.BAD_REQUEST);
    }

    const existing = await prisma.user.findUnique({ where: { username: data.username } });
    if (existing) {
      throw new ApiError("Username already in use", STATUS_CODES.CONFLICT);
    }
    await assertUsernameFreeOnOtherSide(data.username);

    const passwordHash = await hashPassword(data.password);

    const salesperson = await prisma.user.create({
      data: {
        name: data.name,
        username: data.username,
        phone: data.phone,
        passwordHash,
        role: Role.SALESPERSON,
        status: UserStatus.ACTIVE,
        reportingManagerId: data.reportingManagerId,
        createdById: adminId,
      },
    });

    return toPublicUser(salesperson);
  }

  async listSalespersons() {
    const salespersons = await prisma.user.findMany({
      where: { role: Role.SALESPERSON, status: { not: UserStatus.DELETED } },
      include: { reportingManager: { select: { id: true, name: true, username: true } }, sectionAccess: { select: { section: true } } },
      orderBy: { createdAt: "desc" },
    });

    // sectionAccess: the extra Admin Panel sections this telecaller holds (Team Lead access), for the Users screen.
    return salespersons.map((sp) => ({ ...toPublicUser(sp), reportingManager: sp.reportingManager, sectionAccess: sp.sectionAccess.map((a) => a.section).sort() }));
  }

  private async getSalespersonOrThrow(id: string) {
    const salesperson = await prisma.user.findUnique({ where: { id } });
    if (!salesperson || salesperson.role !== Role.SALESPERSON || salesperson.status === UserStatus.DELETED) {
      throw new ApiError("Salesperson not found", STATUS_CODES.NOT_FOUND);
    }
    return salesperson;
  }

  async updateSalesperson(id: string, data: UpdateSalespersonBody) {
    const existing = await this.getSalespersonOrThrow(id);
    const username = await usernameChange(id, data.username, existing.username);
    const isReassignment =
      data.reportingManagerId !== undefined && data.reportingManagerId !== existing.reportingManagerId;

    if (isReassignment) {
      const manager = await this.getManagerOrThrow(data.reportingManagerId as string);
      if (manager.status !== UserStatus.ACTIVE) {
        throw new ApiError("Reporting manager is not active", STATUS_CODES.BAD_REQUEST);
      }
    }

    const salesperson = await prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id },
        data: {
          name: data.name,
          phone: data.phone,
          status: data.status,
          reportingManagerId: data.reportingManagerId,
          ...(username !== undefined ? { username } : {}),
        },
        include: { reportingManager: { select: { id: true, name: true, username: true } } },
      });

      if (isReassignment) {
        // Old manager loses visibility entirely — including any group they'd
        // already placed this salesperson in.
        await tx.groupMember.updateMany({
          where: { userId: id, isActive: true, group: { managerId: { not: data.reportingManagerId } } },
          data: { isActive: false },
        });
      }

      return updated;
    });

    return { ...toPublicUser(salesperson), reportingManager: salesperson.reportingManager };
  }

  async resetSalespersonPassword(id: string, password: string) {
    await this.getSalespersonOrThrow(id);

    const passwordHash = await hashPassword(password);
    const salesperson = await prisma.user.update({
      where: { id },
      data: { passwordHash },
    });

    return toPublicUser(salesperson);
  }

  async createHr(data: CreateHrBody) {
    const existing = await prisma.user.findUnique({ where: { username: data.username } });
    if (existing) {
      throw new ApiError("Username already in use", STATUS_CODES.CONFLICT);
    }
    await assertUsernameFreeOnOtherSide(data.username);

    const passwordHash = await hashPassword(data.password);

    const hr = await prisma.user.create({
      data: {
        name: data.name,
        username: data.username,
        phone: data.phone,
        passwordHash,
        role: Role.HR,
        status: UserStatus.ACTIVE,
      },
    });

    return toPublicUser(hr);
  }

  // Role is fixed to ADMIN here (never taken from input). Duplicate username/email/mobile are rejected up front; the unique indexes catch a race.
  async createAdmin(creatorId: string, data: CreateAdminBody) {
    const clash = await prisma.user.findFirst({
      where: { OR: [{ username: data.username }, { email: data.email }, { phone: data.phone }] },
      select: { username: true, email: true, phone: true },
    });
    if (clash) {
      if (clash.username === data.username) throw new ApiError("Username already in use", STATUS_CODES.CONFLICT);
      if (clash.email === data.email) throw new ApiError("Email already in use", STATUS_CODES.CONFLICT);
      throw new ApiError("Mobile number already in use", STATUS_CODES.CONFLICT);
    }
    await assertUsernameFreeOnOtherSide(data.username);

    const passwordHash = await hashPassword(data.password);

    try {
      const admin = await prisma.user.create({
        data: {
          name: data.name,
          username: data.username,
          email: data.email,
          phone: data.phone,
          passwordHash,
          role: Role.ADMIN,
          status: UserStatus.ACTIVE,
          createdById: creatorId,
        },
      });
      return { ...toPublicUser(admin), email: admin.email };
    } catch (error) {
      if (uniqueViolation(error)) throw new ApiError("Username or email already in use", STATUS_CODES.CONFLICT);
      throw error;
    }
  }

  async listAdmins() {
    const admins = await prisma.user.findMany({ where: { role: Role.ADMIN, status: { not: UserStatus.DELETED } }, orderBy: { createdAt: "desc" } });
    return admins.map((a) => ({ ...toPublicUser(a), email: a.email }));
  }

  /**
   * Edit ONE admin account: name, username, email, phone, status. Only the fields sent are written, only that account (looked up by id and role, so another role is never reachable here), and never the
   * password, role or sessions. Username / email / phone must not belong to anybody else. An admin cannot deactivate their own account, and the last active admin can never be deactivated.
   */
  async updateAdmin(actorId: string, id: string, data: UpdateAdminBody) {
    const target = await prisma.user.findUnique({ where: { id } });
    if (!target || target.role !== Role.ADMIN || target.status === UserStatus.DELETED) throw new ApiError("Admin not found", STATUS_CODES.NOT_FOUND);

    if (data.status === UserStatus.INACTIVE && target.status === UserStatus.ACTIVE) {
      if (target.id === actorId) throw new ApiError("You cannot deactivate your own account", STATUS_CODES.FORBIDDEN);
      const activeAdmins = await prisma.user.count({ where: { role: Role.ADMIN, status: UserStatus.ACTIVE } });
      if (activeAdmins <= 1) throw new ApiError("Cannot deactivate the last active Admin", STATUS_CODES.FORBIDDEN);
    }

    const username = await usernameChange(id, data.username, target.username);
    if (data.email !== undefined && data.email !== target.email) {
      const taken = await prisma.user.findFirst({ where: { email: data.email, id: { not: id } }, select: { id: true } });
      if (taken) throw new ApiError("Email already in use", STATUS_CODES.CONFLICT);
    }
    if (data.phone !== undefined && data.phone !== target.phone) {
      const taken = await prisma.user.findFirst({ where: { phone: data.phone, id: { not: id } }, select: { id: true } });
      if (taken) throw new ApiError("Mobile number already in use", STATUS_CODES.CONFLICT);
    }

    try {
      const updated = await prisma.user.update({
        where: { id },
        data: {
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(username !== undefined ? { username } : {}),
          ...(data.email !== undefined ? { email: data.email } : {}),
          ...(data.phone !== undefined ? { phone: data.phone } : {}),
          ...(data.status !== undefined ? { status: data.status } : {}),
        },
      });
      logger.info(`[admin] admin ${id} edited by ${actorId}: ${Object.keys(data).join(",")}`);
      return { ...toPublicUser(updated), email: updated.email };
    } catch (error) {
      if (uniqueViolation(error)) throw new ApiError("Username or email already in use", STATUS_CODES.CONFLICT);
      throw error;
    }
  }

  // Password reset for HR and ADMIN accounts (route is ADMIN-only). The role is checked so this can't be used on any other account by id.
  private async resetPasswordForRole(id: string, password: string, role: Role, label: string) {
    const target = await prisma.user.findUnique({ where: { id } });
    if (!target || target.role !== role || target.status === UserStatus.DELETED) throw new ApiError(`${label} not found`, STATUS_CODES.NOT_FOUND);
    const passwordHash = await hashPassword(password);
    const updated = await prisma.user.update({ where: { id }, data: { passwordHash } });
    return { ...toPublicUser(updated), email: updated.email };
  }

  resetHrPassword(id: string, password: string) {
    return this.resetPasswordForRole(id, password, Role.HR, "HR user");
  }

  resetAdminPassword(id: string, password: string) {
    return this.resetPasswordForRole(id, password, Role.ADMIN, "Admin");
  }

  async listHr() {
    const hrUsers = await prisma.user.findMany({
      where: { role: Role.HR, status: { not: UserStatus.DELETED } },
      orderBy: { createdAt: "desc" },
    });
    return hrUsers.map(toPublicUser);
  }

  async createRecruiter(creatorId: string, data: CreateRecruiterBody) {
    const existing = await prisma.user.findUnique({ where: { username: data.username } });
    if (existing) throw new ApiError("Username already in use", STATUS_CODES.CONFLICT);
    await assertUsernameFreeOnOtherSide(data.username);

    const passwordHash = await hashPassword(data.password);
    const recruiter = await prisma.user.create({
      data: {
        name: data.name,
        username: data.username,
        phone: data.phone,
        passwordHash,
        role: Role.RECRUITER,
        status: UserStatus.ACTIVE,
        createdById: creatorId,
      },
    });
    return toPublicUser(recruiter);
  }

  async listRecruiters() {
    const recruiters = await prisma.user.findMany({ where: { role: Role.RECRUITER, status: { not: UserStatus.DELETED } }, orderBy: { createdAt: "desc" } });
    return recruiters.map(toPublicUser);
  }

  private async getRecruiterOrThrow(id: string) {
    const recruiter = await prisma.user.findUnique({ where: { id } });
    if (!recruiter || recruiter.role !== Role.RECRUITER || recruiter.status === UserStatus.DELETED) throw new ApiError("Recruiter not found", STATUS_CODES.NOT_FOUND);
    return recruiter;
  }

  async updateRecruiter(id: string, data: UpdateRecruiterBody) {
    const existing = await this.getRecruiterOrThrow(id);
    const username = await usernameChange(id, data.username, existing.username);
    try {
      const recruiter = await prisma.user.update({
        where: { id },
        data: { name: data.name, phone: data.phone, status: data.status, ...(username !== undefined ? { username } : {}) },
      });
      return toPublicUser(recruiter);
    } catch (error) {
      if (uniqueViolation(error)) throw new ApiError("Username already in use", STATUS_CODES.CONFLICT);
      throw error;
    }
  }

  async resetRecruiterPassword(id: string, password: string) {
    await this.getRecruiterOrThrow(id);
    const passwordHash = await hashPassword(password);
    const recruiter = await prisma.user.update({ where: { id }, data: { passwordHash } });
    return toPublicUser(recruiter);
  }

  // Org-wide group (team) management. Unlike manager.service's getOwnedGroup,
  // this never checks who manages the group — admin/HR can act on any of them.
  private async getGroupOrThrow(groupId: string) {
    const group = await prisma.group.findUnique({ where: { id: groupId } });
    if (!group) {
      throw new ApiError("Group not found", STATUS_CODES.NOT_FOUND);
    }
    return group;
  }

  async createGroup(data: CreateGroupBody) {
    const manager = await this.getManagerOrThrow(data.managerId);
    if (manager.status !== UserStatus.ACTIVE) {
      throw new ApiError("Manager is not active", STATUS_CODES.BAD_REQUEST);
    }

    return prisma.group.create({
      data: {
        name: data.name,
        description: data.description,
        managerId: data.managerId,
        status: GroupStatus.ACTIVE,
      },
    });
  }

  async listGroups() {
    return prisma.group.findMany({
      include: {
        manager: { select: { id: true, name: true, username: true } },
        members: {
          where: { isActive: true, user: { status: { not: UserStatus.DELETED } } },
          include: { user: { select: { id: true, name: true, username: true, phone: true, status: true } } },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  async getGroupById(groupId: string) {
    await this.getGroupOrThrow(groupId);

    return prisma.group.findUnique({
      where: { id: groupId },
      include: {
        manager: { select: { id: true, name: true, username: true } },
        members: {
          where: { isActive: true, user: { status: { not: UserStatus.DELETED } } },
          include: { user: { select: { id: true, name: true, username: true, phone: true, status: true } } },
        },
      },
    });
  }

  async updateGroup(groupId: string, data: UpdateGroupBody) {
    await this.getGroupOrThrow(groupId);

    if (data.managerId) {
      const manager = await this.getManagerOrThrow(data.managerId);
      if (manager.status !== UserStatus.ACTIVE) {
        throw new ApiError("Manager is not active", STATUS_CODES.BAD_REQUEST);
      }
    }

    return prisma.group.update({
      where: { id: groupId },
      data: {
        name: data.name,
        description: data.description,
        status: data.status,
        managerId: data.managerId,
      },
    });
  }

  async deleteGroup(groupId: string) {
    await this.getGroupOrThrow(groupId);

    return prisma.group.update({
      where: { id: groupId },
      data: { status: GroupStatus.INACTIVE },
    });
  }

  async addNewSalesperson(groupId: string, adminId: string, data: AddSalespersonBody) {
    const group = await this.getGroupOrThrow(groupId);

    const existing = await prisma.user.findUnique({ where: { username: data.username } });
    if (existing) {
      throw new ApiError("Username already in use", STATUS_CODES.CONFLICT);
    }
    await assertUsernameFreeOnOtherSide(data.username);

    const passwordHash = await hashPassword(data.password);

    const salesperson = await prisma.user.create({
      data: {
        name: data.name,
        username: data.username,
        phone: data.phone,
        passwordHash,
        role: Role.SALESPERSON,
        status: UserStatus.ACTIVE,
        reportingManagerId: group.managerId,
        createdById: adminId,
      },
    });

    await prisma.groupMember.create({
      data: { groupId: group.id, userId: salesperson.id, joinedAt: new Date(), isActive: true },
    });

    return toPublicUser(salesperson);
  }

  async addExistingSalesperson(groupId: string, data: AddExistingMemberBody) {
    const group = await this.getGroupOrThrow(groupId);

    const user = await this.getSalespersonOrThrow(data.userId);

    const existingMembership = await prisma.groupMember.findUnique({
      where: { groupId_userId: { groupId: group.id, userId: user.id } },
    });

    await prisma.$transaction(async (tx) => {
      if (existingMembership) {
        if (existingMembership.isActive) {
          throw new ApiError("Salesperson already in group", STATUS_CODES.CONFLICT);
        }
        await tx.groupMember.update({
          where: { id: existingMembership.id },
          data: { isActive: true, joinedAt: new Date() },
        });
      } else {
        await tx.groupMember.create({
          data: { groupId: group.id, userId: user.id, joinedAt: new Date(), isActive: true },
        });
      }

      if (user.reportingManagerId !== group.managerId) {
        // Moving a salesperson into a group owned by a different manager hands
        // visibility to that manager — the old manager loses this salesperson
        // entirely, including any group they'd already placed them in.
        await tx.user.update({ where: { id: user.id }, data: { reportingManagerId: group.managerId } });
        await tx.groupMember.updateMany({
          where: { userId: user.id, isActive: true, group: { managerId: { not: group.managerId } } },
          data: { isActive: false },
        });
      }
    });

    return toPublicUser(user);
  }

  async removeSalesperson(groupId: string, userId: string) {
    const group = await this.getGroupOrThrow(groupId);

    const membership = await prisma.groupMember.findUnique({
      where: { groupId_userId: { groupId: group.id, userId } },
    });

    if (!membership || !membership.isActive) {
      throw new ApiError("Salesperson not found in this group", STATUS_CODES.NOT_FOUND);
    }

    await prisma.groupMember.update({
      where: { id: membership.id },
      data: { isActive: false },
    });
  }
}

export default AdminService;
