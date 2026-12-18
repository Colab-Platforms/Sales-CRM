import { randomUUID } from "node:crypto";

// BACKGROUND JOBS for big "Assign telecallers" saves. One HTTP request that writes 10,000+ leads in one transaction outlives the proxy / client timeout ("No response from the server"), and the single
// transaction then has to be redone from scratch. Instead the request only STARTS a job; the server applies the plan in small chunks (one transaction each) and the page polls the progress.
// Safe to repeat: a lead already with its telecaller is skipped ("unchanged"), so re-running a plan that partly finished never duplicates history. Jobs live in this process's memory only.

export const ASSIGN_CHUNK_SIZE = 1000;
/** Up to this many leads are still saved inside the request (fast, one transaction); more become a job. */
export const ASSIGN_SYNC_LIMIT = 1500;
const KEEP_MS = 3_600_000;

export interface AssignJob {
  id: string;
  userId: string;
  status: "RUNNING" | "DONE" | "FAILED";
  total: number;
  processed: number;
  assignedCount: number;
  unchangedCount: number;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

const jobs = new Map<string, AssignJob>();

export const getAssignJob = (id: string, userId: string): AssignJob | null => {
  const j = jobs.get(id);
  return j && j.userId === userId ? j : null;
};

export const hasRunningJob = (userId: string): boolean => [...jobs.values()].some((j) => j.userId === userId && j.status === "RUNNING");

/** Starts applying `plan` in chunks through `applyChunk`; returns at once. A failed chunk stops the job; the chunks before it stay saved and a re-run skips them. */
export function startAssignJob<P>(userId: string, plan: P[], applyChunk: (chunk: P[]) => Promise<{ assignedCount: number; unchangedCount: number }>, chunkSize = ASSIGN_CHUNK_SIZE): AssignJob {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.finishedAt && now - j.finishedAt > KEEP_MS) jobs.delete(id);
  const job: AssignJob = { id: randomUUID(), userId, status: "RUNNING", total: plan.length, processed: 0, assignedCount: 0, unchangedCount: 0, error: null, startedAt: now, finishedAt: null };
  jobs.set(job.id, job);
  void (async () => {
    try {
      for (let i = 0; i < plan.length; i += chunkSize) {
        const r = await applyChunk(plan.slice(i, i + chunkSize));
        job.assignedCount += r.assignedCount;
        job.unchangedCount += r.unchangedCount;
        job.processed = Math.min(plan.length, i + chunkSize);
      }
      job.status = "DONE";
    } catch (error) {
      job.status = "FAILED";
      job.error = `${error instanceof Error ? error.message : "Assignment stopped"}. ${job.assignedCount.toLocaleString("en-IN")} lead(s) were already assigned; run it again to finish (already assigned leads are skipped).`;
    } finally {
      job.finishedAt = Date.now();
    }
  })();
  return job;
}
