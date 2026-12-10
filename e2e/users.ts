export const ROLES = ["ADMIN", "MANAGER", "HR", "SALESPERSON", "RECRUITER"] as const;
export type E2ERole = (typeof ROLES)[number];
/** Throw-away password for the isolated test database only. */
export const PASSWORD = "E2e-Pass#2026";
export const usernameFor = (role: E2ERole) => `e2e_${role.toLowerCase()}`;
