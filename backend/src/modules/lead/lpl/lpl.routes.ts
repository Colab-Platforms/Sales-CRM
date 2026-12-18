import { Router, type RequestHandler } from "express";
import { sendResponse } from "@/utils/responseUtils.js";
import { validNotification } from "./lpl.google.js";
import { enabled, getLplState, lplEvents, queueLplSync, syncLpl } from "./lpl.sync.js";
import { LplError } from "./lpl.rows.js";

export const googleLplWebhook: RequestHandler = async (req, res) => {
  if (!enabled() || process.env.DISABLE_BACKGROUND_JOBS === "true") {
    res.sendStatus(404);
    return;
  }
  // Drive may deliver this handshake before files.watch returns its channel details.
  if (req.get("x-goog-resource-state") === "sync") {
    res.status(204).end();
    return;
  }
  const token = req.get("x-goog-channel-token");
  const id = req.get("x-goog-channel-id");
  const resource = req.get("x-goog-resource-id");
  if (!id || !resource || !token || !/^[a-f0-9]{64}$/.test(token)) {
    res.sendStatus(403);
    return;
  }
  const state = await getLplState();
  if (!validNotification(state.watch, id, resource, token)) {
    res.sendStatus(403);
    return;
  }
  if (!state.paused) queueLplSync();
  res.status(204).end();
};

export const lplAdmin = Router();

lplAdmin.get("/", async (_req, res) => {
  if (!enabled()) return sendResponse(res, true, { enabled: false }, "OK", 200);
  const { watch, ...state } = await getLplState();
  const live = Boolean(watch && watch.expires > Date.now() && process.env.DISABLE_BACKGROUND_JOBS !== "true");
  sendResponse(res, true, { ...state, enabled: true, live }, "OK", 200);
});

lplAdmin.post("/sync", async (_req, res) => {
  try {
    await syncLpl();
    sendResponse(res, true, null, "Sync complete", 200);
  } catch (error) {
    sendResponse(res, false, null, error instanceof LplError ? error.message : "Could not run LPL sync.", 503);
  }
});

lplAdmin.get("/events", (_req, res) => {
  if (!enabled()) return res.sendStatus(403);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  const refresh = () => res.write('data: {"refresh":true}\n\n');
  lplEvents.on("refresh", refresh);
  refresh();
  const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
  res.on("close", () => {
    clearInterval(ping);
    lplEvents.off("refresh", refresh);
  });
});
