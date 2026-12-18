// WHERE AN ERROR CAME FROM. "connect ECONNREFUSED" or "ETIMEDOUT" says nothing about the source: a provider's network call fails with the very same words as the database's. So the database
// layer marks every error at the moment it leaves it (lib/prisma.ts), and the request remembers those errors - a controller that passes only the MESSAGE on can still be matched to its origin.
// No imports from the application: the database layer, the error classifier and the response helper all use this.

import { AsyncLocalStorage } from "node:async_hooks";

const MARKED = new WeakSet<object>();

interface RequestErrors {
  databaseErrors: unknown[];
}
const requestErrors = new AsyncLocalStorage<RequestErrors>();
const MAX_REMEMBERED = 20;

/** Express middleware: gives each request its own memory of database errors. Mount it after the body parsers and before the routes. */
export function trackErrorOrigin(_req: unknown, _res: unknown, next: () => void): void {
  requestErrors.run({ databaseErrors: [] }, next);
}

/** For tests and background work: runs `work` with its own error memory. */
export const withErrorOrigin = <T>(work: () => T): T => requestErrors.run({ databaseErrors: [] }, work);

/** Records that this error object was raised by the database layer. Returns the same object. */
export function markDatabaseError<T>(error: T): T {
  if (error && typeof error === "object") {
    MARKED.add(error);
    const store = requestErrors.getStore();
    if (store && store.databaseErrors.length < MAX_REMEMBERED && !store.databaseErrors.includes(error)) store.databaseErrors.push(error);
  }
  return error;
}

export const databaseErrorsOfThisRequest = (): readonly unknown[] => requestErrors.getStore()?.databaseErrors ?? [];

/** True only with evidence of the source: marked by the database layer, or an object that only Prisma / its database adapter produces. */
export function isDatabaseSourced(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (MARKED.has(error)) return true;
  const e = error as { name?: unknown; clientVersion?: unknown; meta?: { driverAdapterError?: unknown } };
  return (typeof e.name === "string" && /^(PrismaClient|DriverAdapterError)/.test(e.name)) || typeof e.clientVersion === "string" || Boolean(e.meta?.driverAdapterError);
}

type AnyFunction = (...args: unknown[]) => unknown;

/**
 * Wraps a Prisma driver adapter (factory, connection and transactions) so that every error leaving it is marked. This is the only place that sees ALL of them: when the database cannot be reached the
 * Neon driver throws a bare websocket ErrorEvent with no code and no Prisma class. The errors themselves are passed on unchanged.
 */
export function tagDatabaseErrors<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, property) {
      const value = Reflect.get(object, property, object) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const wrapResult = (result: unknown): unknown => {
          // a connection or a transaction handed out by the adapter is wrapped too, so its queries, commit and rollback are covered
          if (result && typeof result === "object" && ("queryRaw" in result || "commit" in result)) return tagDatabaseErrors(result as object);
          return result;
        };
        try {
          const result = (value as AnyFunction).apply(object, args);
          if (result && typeof (result as Promise<unknown>).then === "function") {
            return (result as Promise<unknown>).then(wrapResult, (error: unknown) => {
              throw markDatabaseError(error);
            });
          }
          return wrapResult(result);
        } catch (error) {
          throw markDatabaseError(error);
        }
      };
    },
  });
}
