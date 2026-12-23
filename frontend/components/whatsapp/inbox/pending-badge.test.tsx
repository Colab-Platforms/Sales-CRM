// Run with: ../backend/node_modules/.bin/tsx --test components/whatsapp/inbox/pending-badge.test.tsx
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { PendingBadge } from "./pending-badge";

const text = (h: string) => h.replace(/<[^>]+>/g, "").trim();

describe("pending-reply badge", () => {
  it("shows the number of waiting conversations in a round badge", () => {
    const h = renderToStaticMarkup(<PendingBadge count={5} label="Inbox conversations" />);
    assert.match(h, /data-testid="pending-badge"/);
    assert.match(h, /rounded-full/);
    assert.equal(text(h), "5");
    assert.match(h, /aria-label="5 Inbox conversations waiting for a reply"/);
  });

  it("shows nothing when nobody is waiting, or before the number has loaded", () => {
    for (const count of [0, undefined, -1]) assert.equal(renderToStaticMarkup(<PendingBadge count={count} label="x" />), "");
  });

  it("caps a very large number", () => {
    assert.equal(text(renderToStaticMarkup(<PendingBadge count={250} label="x" />)), "99+");
  });
});
