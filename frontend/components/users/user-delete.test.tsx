// Run with: ../backend/node_modules/.bin/tsx --test components/users/user-delete.test.tsx
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { BulkDeleteBar, HeaderCheckbox, RowCheckbox, RowDeleteButton, roleLabel, type SelectableUser, type UserSelection } from "./user-delete";

const me: SelectableUser = { id: "me", name: "Me Admin", role: "ADMIN" };
const sp: SelectableUser = { id: "sp1", name: "Asha Sales", role: "SALESPERSON" };
const mgr: SelectableUser = { id: "m1", name: "Ravi Manager", role: "MANAGER" };
const selection = (picked: string[]): UserSelection => ({ currentUserId: "me", isSelected: (id) => picked.includes(id), toggle: () => {}, setMany: () => {}, requestDelete: () => {} });
const html = (el: React.ReactElement) => renderToStaticMarkup(<table><thead><tr>{el}</tr></thead></table>);

describe("Users delete controls", () => {
  it("your own row cannot be selected or deleted", () => {
    assert.match(renderToStaticMarkup(<RowCheckbox user={me} selection={selection([])} />), /disabled=""/);
    assert.equal(renderToStaticMarkup(<RowDeleteButton user={me} selection={selection([])} />), "");
    assert.match(renderToStaticMarkup(<RowDeleteButton user={sp} selection={selection([])} />), /Delete/);
    assert.doesNotMatch(renderToStaticMarkup(<RowCheckbox user={sp} selection={selection([])} />), /disabled=""/);
  });
  it("the header checkbox is checked only when every selectable row is, and ignores your own row", () => {
    assert.doesNotMatch(html(<HeaderCheckbox users={[me, sp]} selection={selection([])} label="Admins" />), /checked/);
    assert.match(html(<HeaderCheckbox users={[me, sp]} selection={selection(["sp1"])} label="Admins" />), /checked/);
    assert.match(html(<HeaderCheckbox users={[me]} selection={selection([])} label="Admins" />), /disabled=""/);
  });
  it("the bulk bar shows the count across roles and offers Select all / Delete selected", () => {
    const t = renderToStaticMarkup(<BulkDeleteBar selected={[sp, mgr]} all={[me, sp, mgr]} selection={selection(["sp1", "m1"])} onClear={() => {}} />).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    assert.match(t, /2 selected/);
    assert.match(t, /Unselect all/);
    assert.match(t, /Delete selected \( ?2 ?\)/);
    assert.match(renderToStaticMarkup(<BulkDeleteBar selected={[sp]} all={[me, sp, mgr]} selection={selection(["sp1"])} onClear={() => {}} />), /Select all \(2\)/);
  });
  it("labels roles", () => {
    assert.equal(roleLabel("SALESPERSON"), "Salesperson");
    assert.equal(roleLabel("HR"), "HR");
    assert.equal(roleLabel(null), "Unknown");
  });
});
