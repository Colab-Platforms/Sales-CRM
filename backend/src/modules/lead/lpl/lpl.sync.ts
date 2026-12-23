import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { prisma } from "@/lib/prisma.js";
import { generateLeadNumber } from "@/utils/leadNumber.js";
import { resolvePublicBackendUrl } from "../../cashfree/cashfree.config.js";
import { advisoryLock, type Db } from "../../integrations/integrations.common.js";
import { applyChanges, matchSubmissions } from "./lpl.reconcile.js";
import { readLpl, spreadsheetId, watchFile, webhookPath, type Watch } from "./lpl.google.js";
import { LplError, type Submission } from "./lpl.rows.js";
import { addToLplSegment } from "./lpl.segment.js";
import LeadService from "../lead.service.js";
import { lplProvider as provider, lplTeam, lplWorkDay, startLplHandoff } from "./lpl.routing.js";

const sourceKey = { code: provider };
const hour = 60 * 60 * 1000;
export const lplEvents = new EventEmitter().setMaxListeners(0);
export const enabled = () => process.env.LPL_SYNC_ENABLED === "true";

type Report = {
  created: number;
  updated: number;
  skipped: number;
  issues: { row: number; reason: string }[];
};
type Config = { watch?: Watch; report?: Report; spreadsheetId?: string };

export async function getLplState() {
  const source = await prisma.source.findUnique({ where: sourceKey });
  const config = source?.config as Config | null;
  const current = config?.spreadsheetId === spreadsheetId ? config : null;
  return {
    paused: source?.status === "INACTIVE",
    lastSync: source?.lastSyncedAt ?? null,
    error: source?.lastSyncError ?? null,
    report: current?.report ?? null,
    watch: current?.watch,
  };
}

// The unique (provider, externalEventId) receipt and lead commit together. A retry or an
// overlapping worker can only insert the submissions it claimed, even after a CRM deletion.
async function claimRows(tx: Db, sourceId: string, rows: Submission[]) {
  const now = new Date();
  const receipts = await tx.webhookEvent.createManyAndReturn({
    data: rows.map(({ key }) => ({
      provider, sourceId, externalEventId: key, eventType: "LPL_SUBMISSION",
      status: "PROCESSED" as const, receivedAt: now, processedAt: now, payload: {},
    })),
    select: { externalEventId: true },
    skipDuplicates: true,
  });
  return new Set(receipts.map(receipt => receipt.externalEventId));
}

export async function saveSubmissions(tx: Db, sourceId: string, rows: Submission[]) {
  if (!rows.length) return 0;
  const claimed = await claimRows(tx, sourceId, rows);
  const leads = rows.filter(row => claimed.has(row.key)).map(({ lead }, index) => ({
    ...lead,
    sourceId,
    id: randomUUID(),
    leadNumber: generateLeadNumber() + "-" + index,
  }));
  if (!leads.length) return 0;
  const { managerId, yash } = await lplTeam(tx);
  await tx.lead.createMany({ data: leads.map(lead => ({ ...lead, assignedManagerId: managerId })) });
  await tx.activity.createMany({
    data: leads.map(lead => ({
      leadId: lead.id, type: "LEAD_CREATED" as const, title: "Lead imported from Google Sheets (LPL)",
    })),
  });
  // Sheet submissions are distributor enquiries: they carry the same campaign segment as the imported distributor
  // lists, so the Leads page's Campaign segment filter lists both (lpl.segment.ts).
  await addToLplSegment(tx, leads.map(lead => lead.id));
  await new LeadService().bulkAssignLeadsToSalesperson(tx, leads.map(lead => ({
    lead: { ...lead, ownerId: null }, salesperson: yash, groupId: yash.groupId,
  })), null, "LPL", new Date(), lplWorkDay(new Date()));
  return leads.length;
}

export async function reconcileLpl(tx: Db, sourceId: string, input: Awaited<ReturnType<typeof readLpl>>): Promise<Report> {
  await advisoryLock(tx, provider);
  const receipts = await tx.webhookEvent.findMany({ where: { provider, sourceId }, select: { externalEventId: true } });
  const seen = new Set(receipts.flatMap(event => event.externalEventId ? [event.externalEventId] : []));
  const { fresh, changes, migrated, issues } = await matchSubmissions(tx, sourceId, input.submissions, seen);
  if (migrated.length) await claimRows(tx, sourceId, migrated);
  let created = 0;
  for (let i = 0; i < fresh.length; i += 500) {
    created += await saveSubmissions(tx, sourceId, fresh.slice(i, i + 500));
  }
  for (let i = 0; i < changes.length; i += 500) {
    await applyChanges(tx, changes.slice(i, i + 500));
  }
  const skipped = input.submissions.length + input.duplicates - created - changes.length - issues.length;
  return { created, updated: changes.length, skipped, issues: [...input.issues, ...issues] };
}

async function runSync() {
  const source = await prisma.source.upsert({
    where: sourceKey,
    create: { ...sourceKey, type: "API", name: "Google Sheets - LPL" },
    update: {},
  });
  if (source.status !== "ACTIVE") return;
  const previous = source.config as Config | null;
  const config: Config = previous?.spreadsheetId === spreadsheetId ? { ...previous } : { spreadsheetId };
  const base = process.env.DISABLE_BACKGROUND_JOBS === "true" ? null : resolvePublicBackendUrl();
  const address = base && base + webhookPath;
  let warning: string | null = null;
  if (address && (!config.watch || config.watch.address !== address || config.watch.expires < Date.now() + 8 * hour)) {
    try {
      config.watch = await watchFile(address);
    } catch {
      warning = "Drive notifications could not be enabled. Check the Drive API and public webhook address.";
    }
    // Accept callbacks during the first import. A missed change before this write
    // is covered by the sheet snapshot that follows.
    if (!warning) await prisma.source.update({ where: sourceKey, data: { config } });
  }
  try {
    const input = await readLpl();
    await prisma.$transaction(async tx => {
      const report = await reconcileLpl(tx, source.id, input);
      await tx.source.update({
        where: sourceKey,
        data: { config: { ...config, report }, lastSyncedAt: new Date(), lastSyncStatus: warning || report.issues.length ? "WARNING" : "OK", lastSyncError: warning },
      });
    }, { timeout: 45_000 });
  } catch (error) {
    const message = error instanceof LplError ? error.message : "LPL import failed. Retry the sync.";
    await prisma.source.update({
      where: sourceKey,
      data: { lastSyncStatus: "ERROR", lastSyncError: message },
    });
    throw new LplError(message);
  }
}

let running: Promise<void> | undefined;
let pending: NodeJS.Timeout | undefined;
let failures = 0;

export function syncLpl() {
  if (!enabled()) throw new LplError("LPL sync is disabled.");
  if (!running) {
    running = runSync().finally(() => {
      running = undefined;
      lplEvents.emit("refresh");
    });
  }
  return running;
}

// Collapse bursts of Drive changes. A notification during an import needs another read
// because the pending row may have arrived after the current Google response.
export function queueLplSync(delay = 1500) {
  if (pending || !enabled() || process.env.DISABLE_BACKGROUND_JOBS === "true") return;
  pending = setTimeout(async () => {
    pending = undefined;
    if (running) return queueLplSync();
    try {
      await syncLpl();
      failures = 0;
    } catch (error) {
      console.error("[LPL]", error instanceof LplError ? error.message : "Could not run sync.");
      if (++failures <= 3) queueLplSync(30_000 * 2 ** (failures - 1));
    }
  }, delay);
  pending.unref();
}

export function startLplSync() {
  if (!enabled() || process.env.DISABLE_BACKGROUND_JOBS === "true") return;
  startLplHandoff(() => lplEvents.emit("refresh"));
  queueLplSync(0);
  setInterval(() => queueLplSync(0), 6 * hour).unref();
}
