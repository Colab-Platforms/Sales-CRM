// Which side of the CRM the current request or job belongs to: the main CRM, or AI Adoption (same code, its own tables). Set once - at sign-in checks for a request, by the scheduler for a job,
// by the WhatsApp router for an incoming message - and it follows every await from there. lib/prisma.ts reads it to pick the table set.
// Imports nothing from the app: the database layer and the logger both use it.
import { AsyncLocalStorage } from "node:async_hooks";

export type Workspace = "main" | "ai_adoption";

const storage = new AsyncLocalStorage<Workspace>();

export const currentWorkspace = (): Workspace => storage.getStore() ?? "main";

export const isAiAdoption = (): boolean => currentWorkspace() === "ai_adoption";

/** Runs `work` (and everything it awaits or schedules) on the given side. */
export const runInWorkspace = <T>(workspace: Workspace, work: () => T): T => storage.run(workspace, work);

/** First line of every outside service that belongs to the main CRM only (Shopify, Cashfree, Shiprocket, Fastrr, CallerDesk). `ErrorType` is that service's own "not configured" error, so callers handle it as such. */
export function assertMainWorkspace(service: string, ErrorType: new (message: string) => Error = Error): void {
  if (isAiAdoption()) throw new ErrorType(`${service} is not available in AI Adoption`);
}
