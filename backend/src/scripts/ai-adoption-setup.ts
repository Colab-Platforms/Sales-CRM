// Creates the AI Adoption side: its own tables (schema ai_adoption), a database login that can use only them, and its user. Run ONCE per database.
//   npm run ai-adoption:setup                 checks everything and lists the steps; changes nothing
//   npm run ai-adoption:setup -- --apply      does it, in one transaction
//
// Needs DATABASE_URL, DIRECT_URL (the direct, non-pooled address of the same database) and AI_ADOPTION_ADMIN_PASSWORD (the new user's password; only its hash is stored).
// It works on whichever database those point to - check the "Database:" line first. The new connection string goes to backend/.env.ai-adoption and is never printed.
import "dotenv/config";
import { runAiAdoptionSetup } from "../modules/workspace/workspace.setup.js";

try {
  await runAiAdoptionSetup({
    databaseUrl: process.env.DATABASE_URL,
    directUrl: process.env.DIRECT_URL,
    adminPassword: process.env.AI_ADOPTION_ADMIN_PASSWORD,
    outFile: ".env.ai-adoption",
    apply: process.argv.includes("--apply"),
  });
} catch (error) {
  console.error(`Stopped: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
