// Frontend tests for the Leads page's Excel / CSV download.
// Run with: ../backend/node_modules/.bin/tsx --test components/leads/lead-download.test.tsx
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AxiosError, type InternalAxiosRequestConfig } from "axios";
import { apiClient } from "@/lib/api-client/client";
import { leadApi } from "@/lib/api-client/endpoints/lead.api";
import { LeadDownloadMenu, downloadError } from "./lead-download-menu";

const render = (total: number, selectedIds: string[] = []) => renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><LeadDownloadMenu filters={{}} total={total} selectedIds={selectedIds} /></QueryClientProvider>);
const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("the download button", () => {
  it("says how many leads the file will hold: all that match, not the page", () => {
    assert.equal(text(render(12345)), "Download 12,345 leads");
    assert.equal(text(render(1)), "Download 1 lead");
  });
  it("counts the ticked leads instead, once any are ticked", () => {
    assert.equal(text(render(74, ["a", "b"])), "Download 2 selected leads");
    assert.equal(text(render(74, ["a"])), "Download 1 selected lead");
  });
  it("is off while nothing matches or the list is still loading", () => {
    assert.match(render(0), /disabled/);
    assert.doesNotMatch(render(5), /disabled=""/);
  });
});

describe("the download request", () => {
  const adapter = apiClient.defaults.adapter;
  afterEach(() => { apiClient.defaults.adapter = adapter; });

  const failure = () => leadApi.exportLeads({}, "csv").then(() => assert.fail("must fail"), (error: unknown) => error);

  it("sends every filter the list sends, and the format", async () => {
    let sent: InternalAxiosRequestConfig | undefined;
    apiClient.defaults.adapter = async (config) => { sent = config; return { data: new Blob(["x"]), status: 200, statusText: "OK", headers: {}, config }; };
    const filters = {
      search: "asha", workingStatus: "RINGING", segmentId: "seg", customerClass: "VIP", assignment: "UNASSIGNED", aiAgent: "ONLY", aiAgentIntent: "INTERESTED", bucket: "TODAY",
      sourceId: "src", managerId: "NONE", salespersonId: "sp", name: "a", contact: "98", priority: "HIGH", createdFrom: "2026-11-01", createdTo: "2026-11-30",
    } as const;
    const file = await leadApi.exportLeads(filters, "xlsx");
    assert.equal(sent?.url, "/lead/leads/export");
    assert.deepEqual(sent?.params, { ...filters, format: "xlsx" });
    assert.equal(sent?.responseType, "blob");
    assert.match(file.fileName, /^leads-\d{4}-\d{2}-\d{2}\.xlsx$/);
  });

  it("sends only the ticked leads when some are ticked", async () => {
    let sent: InternalAxiosRequestConfig | undefined;
    apiClient.defaults.adapter = async (config) => { sent = config; return { data: new Blob(["x"]), status: 200, statusText: "OK", headers: {}, config }; };
    await leadApi.exportSelectedLeads(["a", "b"], "csv");
    assert.equal(sent?.method, "post");
    assert.equal(sent?.url, "/lead/leads/export");
    assert.deepEqual(JSON.parse(sent?.data as string), { format: "csv", leadIds: ["a", "b"] });
    assert.equal(sent?.responseType, "blob");
  });

  it("shows the server's own reason when it refuses, although a file was expected", async () => {
    apiClient.defaults.adapter = async (config) => {
      throw new AxiosError("Request failed", "ERR_BAD_REQUEST", config, null, { data: new Blob([JSON.stringify({ success: false, message: "Not a real date" })]), status: 400, statusText: "", headers: {}, config });
    };
    assert.equal(downloadError(await failure()), "Not a real date");
  });

  it("says so when the connection drops part-way", async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response("ok")); // the app's health check after a lost connection
    apiClient.defaults.adapter = async (config) => { throw new AxiosError("Network Error", "ERR_NETWORK", config); };
    for (const error of [await failure(), await leadApi.exportSelectedLeads(["a"], "csv").catch((e: unknown) => e)]) assert.match(downloadError(error), /connection to the server was lost/);
  });
});
