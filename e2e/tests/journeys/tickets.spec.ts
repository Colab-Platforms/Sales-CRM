import { expect, test } from "@playwright/test";
import { loginAs, newSession, uid } from "../../helpers";

test.describe("journey: support tickets (salesperson -> manager -> salesperson)", () => {
  test("raise, validate, triage, reply, resolve, reopen and close", async ({ page, browser }) => {
    const subject = `E2E ticket ${uid()}`;
    await loginAs(page, "SALESPERSON");
    await page.goto("/dashboard/tickets");
    await expect(page.getByRole("heading", { name: "My Tickets" })).toBeVisible();

    // validation
    await page.getByRole("button", { name: "Raise ticket" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#ticket-subject").fill("ab");
    await dialog.locator("#ticket-description").fill("too short");
    await dialog.getByRole("button", { name: "Raise ticket" }).click();
    await expect(dialog.getByText("Add a short subject.")).toBeVisible();
    await expect(dialog.getByText("Describe the problem in a few words.")).toBeVisible();

    // raise for real
    await dialog.locator("#ticket-category").selectOption({ label: "Technical bug" });
    await dialog.locator("#ticket-priority").selectOption({ label: "High" });
    await dialog.locator("#ticket-subject").fill(subject);
    await dialog.locator("#ticket-description").fill("The leads page keeps spinning after I log in.");
    await dialog.getByRole("button", { name: "Raise ticket" }).click();
    await expect(page.getByText(/Ticket #\d+ raised\./)).toBeVisible();
    await expect(page.getByRole("button", { name: subject })).toBeVisible(); // lands in the Open tab

    // the manager this salesperson reports to sees it and triages
    const mgr = await newSession(browser, "MANAGER");
    await mgr.goto("/dashboard/tickets");
    await expect(mgr.getByRole("heading", { name: "Support Tickets" })).toBeVisible();
    await mgr.getByRole("button", { name: subject }).click();
    const mDialog = mgr.getByRole("dialog");
    await expect(mDialog.getByText("No replies yet.")).toBeVisible();
    await mDialog.getByRole("button", { name: "Mark in progress" }).click();
    await expect(mgr.getByText("Ticket updated.")).toBeVisible();
    await mDialog.getByLabel("Reply").fill("Looking into it now.");
    await mDialog.getByRole("button", { name: "Send reply" }).click();
    await expect(mDialog.getByText("Looking into it now.")).toBeVisible();
    await mDialog.getByRole("button", { name: "Mark resolved" }).click();
    await expect(mDialog.getByRole("button", { name: "Mark resolved" })).toHaveCount(0);
    await mgr.context().close();

    // the salesperson sees the reply and the resolved status
    await page.reload();
    await page.getByRole("tab", { name: "Resolved" }).click();
    await page.getByRole("button", { name: subject }).click();
    const sDialog = page.getByRole("dialog");
    await expect(sDialog.getByText("Looking into it now.")).toBeVisible();
    // a salesperson cannot triage, only reopen or close
    await expect(sDialog.getByRole("button", { name: "Mark in progress" })).toHaveCount(0);
    await expect(sDialog.getByRole("button", { name: "Mark resolved" })).toHaveCount(0);
    await sDialog.getByRole("button", { name: "Reopen" }).click();
    await expect(page.getByText("Ticket updated.")).toBeVisible();
    await sDialog.getByRole("button", { name: "Close ticket" }).click();
    await expect(sDialog.getByText("This ticket is closed. Reopen it to reply.")).toBeVisible();
  });

  test("HR has no Support Tickets link", async ({ page }) => {
    await loginAs(page, "HR");
    await expect(page.getByRole("link", { name: "Support Tickets" })).toHaveCount(0);
  });
});
