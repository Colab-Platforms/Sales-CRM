import { expect, test } from "@playwright/test";
import { loginAs, mobile, newSession, uid } from "../../helpers";

test.describe("journey: recruitment (HR)", () => {
  test("HR creates a job and an application; a duplicate mobile is refused; a recruiter does not see it", async ({ page, browser }) => {
    const title = `E2E Job ${uid()}`;
    const candidate = `Cand ${uid()}`;
    const phone = mobile();
    await loginAs(page, "HR");
    await page.goto("/dashboard/jobs");
    await expect(page.getByRole("heading", { name: "Jobs" })).toBeVisible();

    await page.getByRole("button", { name: "New job" }).first().click();
    let dialog = page.getByRole("dialog");
    const create = dialog.getByRole("button", { name: "Create job" });
    await expect(create).toBeDisabled();
    await dialog.locator("#job-title").fill(title);
    await dialog.locator("#job-department").fill("Sales");
    await dialog.locator("#job-location").fill("Pune");
    await create.click();
    await expect(page.getByText("Job created.")).toBeVisible();
    const jobRow = page.getByRole("row").filter({ hasText: title });
    await expect(jobRow).toBeVisible();

    await jobRow.getByRole("link", { name: "Open" }).click();
    await expect(page).toHaveURL(/\/dashboard\/jobs\/[0-9a-f-]{36}/);

    const add = async (name: string, mob: string) => {
      await page.getByRole("button", { name: "Add application" }).click();
      dialog = page.getByRole("dialog");
      await dialog.locator("#app-name").fill(name);
      await dialog.locator("#app-mobile").fill(mob);
      await dialog.getByRole("button", { name: "Add application" }).click();
    };
    await add(candidate, phone);
    await expect(page.getByText("Application added.")).toBeVisible();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("row").filter({ hasText: candidate })).toBeVisible();

    // the same mobile again for the same job is refused: the dialog stays open
    await add(`${candidate} again`, phone);
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("row").filter({ hasText: `${candidate} again` })).toHaveCount(0);

    // an unassigned application is invisible to a recruiter
    const rec = await newSession(browser, "RECRUITER");
    await rec.goto("/dashboard/applications");
    await expect(rec.getByText(candidate)).toHaveCount(0);
    await rec.context().close();
  });
});
