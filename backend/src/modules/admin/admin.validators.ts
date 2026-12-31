import { z } from "zod";
import { validateSchema } from "@/utils/validate.js";
import { usernameSchema } from "@/lib/username.js";
import type {
  CreateManagerBody,
  CreateSalespersonBody,
  ResetPasswordBody,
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

const createManagerSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters").max(150, "Name is too long"),
  username: usernameSchema,
  password: z.string().min(6, "Password must be at least 6 characters"),
  phone: z.string().trim().min(7, "Enter a valid phone number").max(20, "Phone number is too long"),
});

const createHrSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters").max(150, "Name is too long"),
  username: usernameSchema,
  password: z.string().min(6, "Password must be at least 6 characters"),
  phone: z.string().trim().min(7, "Enter a valid phone number").max(20, "Phone number is too long"),
});

// Strict: a "role" (or any other) field in the body is rejected, so the role can only ever be set server-side.
const createAdminSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(150, "Name is too long"),
    username: usernameSchema,
    email: z.string().trim().toLowerCase().email("Enter a valid email address").max(255, "Email is too long"),
    password: z.string().min(6, "Password must be at least 6 characters"),
    phone: z.string().trim().min(7, "Enter a valid phone number").max(20, "Phone number is too long"),
  })
  .strict();

// Strict: a role / password / any other field in the body is rejected, so this form can never change a role or touch a password.
const updateAdminSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(150, "Name is too long").optional(),
    username: usernameSchema.optional(),
    email: z.string().trim().toLowerCase().email("Enter a valid email address").max(255, "Email is too long").optional(),
    phone: z.string().trim().min(7, "Enter a valid phone number").max(20, "Phone number is too long").optional(),
    status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, { message: "No fields to update" });

const updateRecruiterSchema = z
  .object({
    username: usernameSchema.optional(),
    name: z.string().min(2, "Name must be at least 2 characters").max(150, "Name is too long").optional(),
    phone: z.string().max(20, "Phone number is too long").optional(),
    status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: "No fields to update" });

const createGroupSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters").max(150, "Name is too long"),
  description: z.string().max(1000, "Description is too long").optional(),
  managerId: z.string().guid("Select a manager"),
});

const updateGroupSchema = z
  .object({
    name: z.string().min(2, "Name must be at least 2 characters").max(150, "Name is too long").optional(),
    description: z.string().max(1000, "Description is too long").optional(),
    status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
    managerId: z.string().guid("Select a valid manager").optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: "No fields to update" });

const addSalespersonSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters").max(150, "Name is too long"),
  username: usernameSchema,
  password: z.string().min(6, "Password must be at least 6 characters"),
  phone: z.string().trim().min(7, "Enter a valid phone number").max(20, "Phone number is too long"),
});

const addExistingMemberSchema = z.object({
  userId: z.string().guid("Select a salesperson"),
});

const createSalespersonSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters").max(150, "Name is too long"),
  username: usernameSchema,
  password: z.string().min(6, "Password must be at least 6 characters"),
  phone: z.string().trim().min(7, "Enter a valid phone number").max(20, "Phone number is too long"),
  // .guid() (not .uuid()) — Postgres's uuid column accepts any UUID-shaped
  // id regardless of RFC 9562 version/variant bits, which .uuid() enforces.
  reportingManagerId: z.string().guid("Select a reporting manager"),
});

const updateManagerSchema = z
  .object({
    username: usernameSchema.optional(),
    name: z.string().min(2, "Name must be at least 2 characters").max(150, "Name is too long").optional(),
    phone: z.string().max(20, "Phone number is too long").optional(),
    status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: "No fields to update" });

const updateSalespersonSchema = z
  .object({
    username: usernameSchema.optional(),
    name: z.string().min(2, "Name must be at least 2 characters").max(150, "Name is too long").optional(),
    phone: z.string().max(20, "Phone number is too long").optional(),
    status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
    reportingManagerId: z.string().guid("Select a valid reporting manager").optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: "No fields to update" });

const resetPasswordSchema = z.object({
  password: z.string().min(6, "Password must be at least 6 characters"),
});

export const validateCreateManagerSchema = (body: unknown) =>
  validateSchema<CreateManagerBody>(createManagerSchema, body);

export const validateResetPasswordSchema = (body: unknown) =>
  validateSchema<ResetPasswordBody>(resetPasswordSchema, body);

export const validateCreateSalespersonSchema = (body: unknown) =>
  validateSchema<CreateSalespersonBody>(createSalespersonSchema, body);

export const validateUpdateManagerSchema = (body: unknown) =>
  validateSchema<UpdateManagerBody>(updateManagerSchema, body);

export const validateUpdateSalespersonSchema = (body: unknown) =>
  validateSchema<UpdateSalespersonBody>(updateSalespersonSchema, body);

const sectionAccessSchema = z.object({ sections: z.array(z.string().trim().min(1).max(50)).max(50) }).strict();

export const validateSectionAccessSchema = (body: unknown) => validateSchema<{ sections: string[] }>(sectionAccessSchema, body);

export const validateCreateHrSchema = (body: unknown) => validateSchema<CreateHrBody>(createHrSchema, body);

export const validateCreateAdminSchema = (body: unknown) => validateSchema<CreateAdminBody>(createAdminSchema, body);

export const validateUpdateAdminSchema = (body: unknown) => validateSchema<UpdateAdminBody>(updateAdminSchema, body);

export const validateCreateRecruiterSchema = (body: unknown) =>
  validateSchema<CreateRecruiterBody>(createHrSchema, body);

export const validateUpdateRecruiterSchema = (body: unknown) =>
  validateSchema<UpdateRecruiterBody>(updateRecruiterSchema, body);

export const validateCreateGroupSchema = (body: unknown) => validateSchema<CreateGroupBody>(createGroupSchema, body);

export const validateUpdateGroupSchema = (body: unknown) => validateSchema<UpdateGroupBody>(updateGroupSchema, body);

export const validateAddSalespersonSchema = (body: unknown) =>
  validateSchema<AddSalespersonBody>(addSalespersonSchema, body);

export const validateAddExistingMemberSchema = (body: unknown) =>
  validateSchema<AddExistingMemberBody>(addExistingMemberSchema, body);
