// Run with: ../backend/node_modules/.bin/tsx --test lib/session-switch.test.ts
// All tabs of a browser share one sign-in. When another tab signs in as someone else, this tab finds out at its next token renewal; it must then start afresh instead of mixing the two users' data.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { restoreSession } from "./api-client/client";
import { useAuthStore } from "../stores/auth-store";
import type { CurrentUser } from "./api-client/types/auth.types";

const main: CurrentUser = { id: "1", name: "Main", username: "main_admin", role: "ADMIN", status: "ACTIVE" };
const ai: CurrentUser = { ...main, id: "2", workspace: "ai_adoption" };
const opened: string[] = [];
const realPost = axios.post;
let refreshed: CurrentUser;

beforeEach(() => {
  opened.length = 0;
  axios.post = (async () => ({ data: { data: { accessToken: "new", user: refreshed } } })) as typeof axios.post;
  (globalThis as { window?: unknown }).window = { location: { assign: (url: string) => void opened.push(url) } };
});
afterEach(() => {
  axios.post = realPost;
  delete (globalThis as { window?: unknown }).window;
});
/** "waiting" = not answered: the request that asked for the renewal is never sent. */
const outcome = () => Promise.race([restoreSession(), new Promise((done) => setTimeout(() => done("waiting"), 50))]);

describe("renewing the session", () => {
  it("carries on for the same user", async () => {
    refreshed = { ...main, name: "Main (renamed)" };
    useAuthStore.getState().setSession("old", main);
    assert.equal(await outcome(), true);
    assert.deepEqual([useAuthStore.getState().token, opened], ["new", []]);
  });
  it("carries on after a page load, when nothing has been shown yet", async () => {
    refreshed = ai;
    useAuthStore.setState({ token: null, user: main }); // the remembered user may be out of date
    assert.equal(await outcome(), true);
    assert.deepEqual([useAuthStore.getState().user?.id, opened], ["2", []]);
  });
  it("reloads the page when it is now someone else, and sends nothing that was waiting", async () => {
    refreshed = ai;
    useAuthStore.getState().setSession("old", main);
    assert.equal(await outcome(), "waiting");
    assert.deepEqual([useAuthStore.getState().user?.id, opened], ["2", ["/dashboard"]]); // the new user is remembered, so the reload does not repeat
  });
});
