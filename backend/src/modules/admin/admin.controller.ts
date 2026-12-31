import { Response } from "express";
import { sendResponse } from "@/utils/responseUtils.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import AdminService from "./admin.service.js";
import type { AuthRequest } from "@/middlewares/auth.js";
import {
  validateCreateManagerSchema,
  validateCreateSalespersonSchema,
  validateResetPasswordSchema,
  validateUpdateManagerSchema,
  validateUpdateSalespersonSchema,
  validateCreateHrSchema,
  validateCreateAdminSchema,
  validateUpdateAdminSchema,
  validateCreateRecruiterSchema,
  validateUpdateRecruiterSchema,
  validateCreateGroupSchema,
  validateUpdateGroupSchema,
  validateAddSalespersonSchema,
  validateAddExistingMemberSchema,
  validateSectionAccessSchema,
} from "./admin.validators.js";

import { getSectionAccess, getSectionCatalog, setSectionAccess } from "./admin.section-access.js";

const adminService = new AdminService();

export const createManager = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateCreateManagerSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await adminService.createManager(value);
    sendResponse(res, true, result, "Manager created successfully.", STATUS_CODES.CREATED);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const listManagers = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await adminService.listManagers();
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const getManager = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await adminService.getManagerById(req.params.id as string);
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const updateManager = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateUpdateManagerSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await adminService.updateManager(req.params.id as string, value);
    sendResponse(res, true, result, "Manager updated successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const deactivateManager = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await adminService.deactivateManager(req.params.id as string);
    sendResponse(res, true, result, "Manager deactivated successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const resetManagerPassword = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateResetPasswordSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await adminService.resetManagerPassword(req.params.id as string, value.password);
    sendResponse(res, true, result, "Manager password updated successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const createSalesperson = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateCreateSalespersonSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await adminService.createSalesperson(req.user!.id, value);
    sendResponse(res, true, result, "Salesperson created successfully.", STATUS_CODES.CREATED);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const listSalespersons = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await adminService.listSalespersons();
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const updateSalesperson = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateUpdateSalespersonSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await adminService.updateSalesperson(req.params.id as string, value);
    sendResponse(res, true, result, "Salesperson updated successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const resetSalespersonPassword = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateResetPasswordSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await adminService.resetSalespersonPassword(req.params.id as string, value.password);
    sendResponse(res, true, result, "Salesperson password updated successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const createHr = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateCreateHrSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await adminService.createHr(value);
    sendResponse(res, true, result, "HR user created successfully.", STATUS_CODES.CREATED);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const createAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateCreateAdminSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }
    const result = await adminService.createAdmin(req.user!.id, value);
    sendResponse(res, true, result, "Admin created successfully.", STATUS_CODES.CREATED);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const updateAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateUpdateAdminSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }
    const result = await adminService.updateAdmin(req.user!.id, req.params.id as string, value);
    sendResponse(res, true, result, "Admin updated successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const listAdmins = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await adminService.listAdmins();
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const createRecruiter = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateCreateRecruiterSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }
    const result = await adminService.createRecruiter(req.user!.id, value);
    sendResponse(res, true, result, "Recruiter created successfully.", STATUS_CODES.CREATED);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const listRecruiters = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await adminService.listRecruiters();
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const updateRecruiter = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateUpdateRecruiterSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }
    const result = await adminService.updateRecruiter(req.params.id as string, value);
    sendResponse(res, true, result, "Recruiter updated successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const resetRecruiterPassword = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateResetPasswordSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }
    const result = await adminService.resetRecruiterPassword(req.params.id as string, value.password);
    sendResponse(res, true, result, "Recruiter password updated successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

const passwordReset =
  (run: (id: string, password: string) => Promise<unknown>, message: string) =>
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      const { error, value } = validateResetPasswordSchema(req.body);
      if (error) {
        sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
        return;
      }
      const result = await run(req.params.id as string, value.password);
      sendResponse(res, true, result, message, STATUS_CODES.OK);
    } catch (error: any) {
      sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
    }
  };

export const resetHrPassword = passwordReset((id, pw) => adminService.resetHrPassword(id, pw), "HR password updated successfully.");
export const resetAdminPassword = passwordReset((id, pw) => adminService.resetAdminPassword(id, pw), "Admin password updated successfully.");

export const listHr = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await adminService.listHr();
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const createGroup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateCreateGroupSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await adminService.createGroup(value);
    sendResponse(res, true, result, "Group created successfully.", STATUS_CODES.CREATED);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const listGroups = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await adminService.listGroups();
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const getGroup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await adminService.getGroupById(req.params.groupId as string);
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const updateGroup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateUpdateGroupSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await adminService.updateGroup(req.params.groupId as string, value);
    sendResponse(res, true, result, "Group updated successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const deleteGroup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await adminService.deleteGroup(req.params.groupId as string);
    sendResponse(res, true, result, "Group deleted successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const addNewSalespersonToGroup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateAddSalespersonSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await adminService.addNewSalesperson(req.params.groupId as string, req.user!.id, value);
    sendResponse(res, true, result, "Salesperson added to group.", STATUS_CODES.CREATED);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const addExistingSalespersonToGroup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateAddExistingMemberSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await adminService.addExistingSalesperson(req.params.groupId as string, value);
    sendResponse(res, true, result, "Salesperson added to group.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const removeSalespersonFromGroup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    await adminService.removeSalesperson(req.params.groupId as string, req.params.userId as string);
    sendResponse(res, true, null, "Salesperson removed from group.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const deleteUsers = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const ids = (req.body as { ids?: unknown })?.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || !ids.every((i) => typeof i === "string" && UUID.test(i))) {
      sendResponse(res, false, null, "Select between 1 and 100 users to delete.", STATUS_CODES.BAD_REQUEST);
      return;
    }
    const result = await adminService.deleteUsers(req.user!.id, ids as string[]);
    const message = result.refused.length === 0 ? `${result.deleted.length} user(s) deleted.` : `${result.deleted.length} deleted, ${result.refused.length} not deleted.`;
    sendResponse(res, true, result, message, STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const deleteUser = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    if (!UUID.test(id)) {
      sendResponse(res, false, null, "Invalid user id.", STATUS_CODES.BAD_REQUEST);
      return;
    }
    const result = await adminService.deleteUsers(req.user!.id, [id]);
    if (result.refused.length > 0) {
      sendResponse(res, false, result, result.refused[0]!.reason, result.refused[0]!.reason === "User not found" ? STATUS_CODES.NOT_FOUND : STATUS_CODES.CONFLICT);
      return;
    }
    sendResponse(res, true, result, "User deleted.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

// Team Lead access (Admin only): which extra Admin Panel sections a telecaller holds.
export const listAccessSections = async (_req: AuthRequest, res: Response): Promise<void> => {
  sendResponse(res, true, getSectionCatalog(), "OK", STATUS_CODES.OK);
};

export const getSalespersonAccess = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    sendResponse(res, true, await getSectionAccess(req.params.id as string), "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const updateSalespersonAccess = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSectionAccessSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }
    sendResponse(res, true, await setSectionAccess(req.user!.id, req.params.id as string, value.sections), "Access updated.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};
