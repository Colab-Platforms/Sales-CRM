// The lead download when things go wrong part-way, through the real controller and the server's compression. No database: only the reading of leads is replaced.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import compression from "compression";
import express from "express";
import { exportLeads } from "./lead.controller.js";
import LeadService from "./lead.service.js";
import type { ExportLead } from "./lead.export.js";

const lead = (i: number) =>
  ({
    id: String(i), leadNumber: `L-${i}`, firstName: "Asha", lastName: null, mobile: "+919876543210", email: null, requirement: `${Math.random()}`, location: null, importData: null, workingStatus: "NEW", priority: "LOW", customerClass: null,
    orderCount: null, totalOrdersValue: null, lastOrderAt: null, createdAt: new Date(), lastContactedAt: null, source: null, owner: null, assignedManager: null, group: null, interestedProduct: null, segments: [], tasks: [], calls: [],
    recoveryActions: [], orders: [], activities: [], _count: { activities: 0 }, whatsappInterested: false,
  }) as unknown as ExportLead;
const batch = Array.from({ length: 1000 }, (_, i) => lead(i));

let base = "";
let close = () => {};
let source: () => AsyncGenerator<ExportLead[]>;
const original = LeadService.prototype.exportBatches;
before(async () => {
  LeadService.prototype.exportBatches = () => source();
  const app = express();
  app.use(compression());
  app.get("/export", (req, _res, next) => { (req as never as { user: unknown }).user = { id: "u1", role: "ADMIN" }; next(); }, exportLeads as never);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/export`;
  close = () => { server.closeAllConnections(); server.close(); };
});
after(() => { LeadService.prototype.exportBatches = original; close(); });

for (const format of ["csv", "xlsx"]) {
  describe(format, () => {
    it("reading fails before anything is sent: a normal error answer, not a file", async () => {
      source = async function* () { throw new Error("boom"); };
      const res = await fetch(`${base}?format=${format}`);
      assert.equal(res.status, 500);
      assert.equal(res.headers.get("content-disposition"), null);
      assert.equal(((await res.json()) as { success: boolean }).success, false);
    });
    it("reading fails part-way: the download fails, it does not end as a short file", async () => {
      source = async function* () { for (let i = 0; i < 5; i++) yield batch; throw new Error("boom"); };
      await assert.rejects(async () => { await (await fetch(`${base}?format=${format}`)).arrayBuffer(); });
    });
    it("the user cancels: no more leads are read", { timeout: 20_000 }, async () => {
      let read = 0;
      let stopped = () => {};
      const ended = new Promise<void>((r) => (stopped = r));
      source = async function* () {
        try {
          for (; read < 100_000; read++) { yield batch; await new Promise((r) => setImmediate(r)); }
        } finally { stopped(); }
      };
      const cancel = new AbortController();
      const res = await fetch(`${base}?format=${format}`, { signal: cancel.signal });
      await res.body!.getReader().read();
      cancel.abort();
      await ended;
      assert.ok(read < 100_000);
    });
  });
}
