import "dotenv/config";
import { readLpl } from "../modules/lead/lpl/lpl.google.js";
import { LplError } from "../modules/lead/lpl/lpl.rows.js";

// Use the real intake parser without starting the API, importing Prisma or registering a Drive watch.
try {
  const { submissions, duplicates, issues } = await readLpl();
  console.log("Connected to Google Sheets · LPL (read-only)");
  console.table({
    "Non-empty rows": submissions.length + duplicates + issues.length,
    "Unique submissions": submissions.length,
    "Repeated submissions in LPL": duplicates,
    "Rows to check": issues.length,
  });
  if (issues.length) {
    console.table(issues.slice(0, 20));
    if (issues.length > 20) console.log("Showing the first 20 issues.");
  }
  console.log("No database writes or webhook registration.");
} catch (error) {
  console.error(error instanceof LplError ? error.message : "Could not check the LPL sheet.");
  process.exitCode = 1;
}
