// Demo recording / abandoned-lead exports. Same shapes as the real background export jobs, but a demo Excel is built at once from the session's fictional rows.
// No audio exists in the demo, so a ZIP of recordings is refused with the reason. As in the real app, the browser downloads through a short-lived random link
// (a plain browser download cannot send the Authorization header); the link serves only the one file it was made for.
import { randomBytes } from "node:crypto";
import type { Request, Response, Router } from "express";
import type { Ctx } from "./demo.admin.js";
import { DAY, demoId } from "./demo.data.js";
import { sendXlsx, xlsxBuffer } from "./demo.export.js";

export const EXPORT_LINK_TTL_MS = 5 * 60_000;
const MAX_LINKS = 100;
const MAX_JOBS = 10;

interface Job { view: Record<string, unknown> & { id: string }; userId: string; buffer: Buffer; fileName: string; rows: number }
// Per session (a WeakMap keyed by the session's world): demo user ids repeat across sessions.
const jobsByWorld = new WeakMap<object, Job[]>();
const links = new Map<string, { job: Job; expires: number }>();

/** The unauthenticated file route: the random key IS the permission, it expires, and it opens exactly one demo file. */
export function downloadByKey(req: Request, res: Response): void {
  const link = links.get(String(req.query.key ?? ""));
  if (!link || link.expires < Date.now() || link.job.view.id !== req.params.exportId) {
    return void res.status(404).json({ success: false, message: "This download link is not valid or has expired.", data: null });
  }
  sendXlsx(res, link.job.buffer, link.job.fileName, link.job.rows);
}

export type ExportSource = (req: Request, query: Record<string, string>) => { headers: string[]; rows: unknown[][] };

export function registerRecordingExports(router: Router, c: Ctx, sources: { leads: ExportSource; recordings: ExportSource }): void {
  const { w, v, ok, fail, roles } = c;
  const gate = roles("ADMIN", "MANAGER");
  const jobsOf = (world: object): Job[] => {
    let list = jobsByWorld.get(world);
    if (!list) jobsByWorld.set(world, (list = []));
    return list;
  };
  const mine = (req: Request) => jobsOf(w(req)).filter((j) => j.userId === v(req).user.id);
  const one = (req: Request) => mine(req).find((j) => j.view.id === String(req.params.exportId));
  const base = "/abandonments/recordings/exports";

  router.post(base, gate, async (req, res) => {
    const input = (req.body ?? {}) as { kind?: unknown; from?: unknown; to?: unknown; filters?: Record<string, unknown> };
    if (input.kind !== "EXCEL" && input.kind !== "ZIP") return void fail(res, 400, "Choose an Excel or ZIP export.");
    if (input.kind === "ZIP") return void fail(res, 422, "Demo: no audio is stored for fictional calls, so a ZIP of recordings cannot be built. Use the Excel export.");
    const day = /^\d{4}-\d{2}-\d{2}$/;
    const from = String(input.from ?? ""), to = String(input.to ?? "");
    if (!day.test(from) || !day.test(to) || from > to) return void fail(res, 400, "Choose a valid date range.");
    const filters = (input.filters ?? {}) as Record<string, unknown>;
    const recording = filters.callRecordings && typeof filters.callRecordings === "object" ? (filters.callRecordings as Record<string, unknown>) : null;
    const ids = (recording ? recording.callIds : filters.ids) as unknown;
    const selected = Array.isArray(ids) ? new Set(ids.map(String)) : null;
    const matching = filters.matching === true;
    // list filters travel as query-string values; a plain date range applies only when neither rows nor "all matching" were chosen
    const query: Record<string, string> = {};
    for (const [k, val] of Object.entries(recording ?? filters)) if (typeof val === "string" || typeof val === "number") query[k] = String(val);
    if (!recording && !selected && !matching) {
      query.dateFrom = new Date(Date.parse(`${from}T00:00:00+05:30`)).toISOString();
      query.dateTo = new Date(Date.parse(`${to}T00:00:00+05:30`) + DAY - 1).toISOString();
    }
    const table = (recording ? sources.recordings : sources.leads)(req, selected ? {} : query);
    // the first column of every source is the row id; it selects the ticked rows and is not written to the file
    const rows = table.rows.filter((r) => !selected || selected.has(String(r[0]))).map((r) => r.slice(1));
    const fileName = recording ? `demo-call-recordings-${from}-to-${to}.xlsx` : `demo-abandoned-leads-${from}-to-${to}.xlsx`;
    const buffer = await xlsxBuffer(recording ? "Recordings" : "Abandoned leads", table.headers.slice(1), rows);
    const now = new Date();
    const job: Job = {
      userId: v(req).user.id, buffer, fileName, rows: rows.length,
      view: {
        id: demoId(32, ++w(req).extra.counter), kind: "EXCEL", status: "COMPLETED", from, to, total: rows.length, processed: rows.length, failed: 0, remaining: 0, percent: 100, duplicates: 0,
        sizeBytes: buffer.length, fileName, errorMessage: null, createdAt: now.toISOString(), finishedAt: now.toISOString(), expiresAt: new Date(now.getTime() + DAY).toISOString(), canDownload: true,
        selection: selected ? "IDS" : matching || recording ? "MATCHING" : null, selectedCount: selected ? selected.size : null, filtered: false, stalled: false, attempts: 0, canRetry: false, callRecordings: Boolean(recording),
      },
    };
    const list = jobsOf(w(req));
    list.unshift(job);
    list.length = Math.min(list.length, MAX_JOBS);
    ok(res, job.view, "Export ready (demo)", 201);
  });
  router.get(base, gate, (req, res) => ok(res, mine(req).map((j) => j.view)));
  router.get(`${base}/:exportId`, gate, (req, res) => { const j = one(req); return j ? ok(res, j.view) : fail(res, 404, "Export not found"); });
  router.post(`${base}/:exportId/retry`, gate, (req, res) => fail(res, one(req) ? 409 : 404, one(req) ? "This export already completed." : "Export not found"));
  router.post(`${base}/:exportId/download-link`, gate, (req, res) => {
    const j = one(req);
    if (!j) return void fail(res, 404, "Export not found");
    for (const [key, link] of links) if (link.expires < Date.now()) links.delete(key);
    if (links.size >= MAX_LINKS) links.delete(links.keys().next().value as string);
    const key = randomBytes(24).toString("hex");
    links.set(key, { job: j, expires: Date.now() + EXPORT_LINK_TTL_MS });
    ok(res, { url: `/demo${base}/${j.view.id}/file?key=${key}` });
  });
}
