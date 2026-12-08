import { jobInterval } from "@/lib/jobInterval.js";
import { PgBoss } from "pg-boss";
import { logger } from "@/utils/logger.js";

// Real job queue (retries/backoff/concurrency), not another setInterval-over-a-table poller like the
// webhook processors use - runs on the same Postgres this app already talks to (its own "pgboss"
// schema, created automatically on first start), so nothing new to host.
//
// Caveat: pg-boss holds a persistent pool and uses LISTEN/NOTIFY + advisory locks, which needs a
// direct Postgres connection - not a transaction-pooling endpoint (e.g. Neon's "-pooler" host, or
// PgBouncer in transaction mode). Point QUEUE_DATABASE_URL at a direct connection if DATABASE_URL is
// pooled; it falls back to DATABASE_URL when unset.
let startPromise: Promise<PgBoss> | null = null;

export function getQueue(): Promise<PgBoss> {
  if (startPromise) return startPromise;

  const connectionString = process.env.QUEUE_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL (or QUEUE_DATABASE_URL) is required for the job queue");

  // pg-boss's own housekeeping would otherwise query every few seconds around the clock. No cron jobs are scheduled here.
  const boss = new PgBoss({ connectionString, schedule: false, superviseIntervalSeconds: 3600, monitorIntervalSeconds: 3600, bamIntervalSeconds: 3600, queueCacheIntervalSeconds: 3600 });
  boss.on("error", (error: Error) => logger.error(`[queue] ${error.message}`));

  startPromise = boss.start().then((started: PgBoss) => {
    logger.info("[queue] pg-boss started");
    return started;
  });
  return startPromise;
}

// Workers do not poll on their own timer (it cannot be slowed at night). Instead they are woken right after a job is
// sent, and by one quiet-aware timer per queue that picks up retries and delayed jobs.
export const WORKER_POLL_SECONDS = 3600;

export async function wakeWorkers(queue: string): Promise<void> {
  const boss = await getQueue();
  for (const worker of boss.getWipData()) if (worker.name === queue) boss.notifyWorker(worker.id);
}

export function wakeWorkersPeriodically(queue: string): void {
  jobInterval(() => void wakeWorkers(queue).catch((error: Error) => logger.warn(`[queue] wake failed: ${error.message}`)), 30_000).unref();
}
