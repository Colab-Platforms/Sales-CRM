// Prisma CLI settings for the AI Adoption tables: the same migrations as the main CRM, applied to the ai_adoption schema (npm run db:deploy:ai). prisma.config.ts, used by every other command, is unchanged.
import { defineConfig } from "prisma/config";
import mainConfig from "./prisma.config.js";

const url = mainConfig.datasource?.url;
if (!url) throw new Error("Set DATABASE_URL (or DIRECT_URL).");
const target = new URL(url);
target.searchParams.set("schema", "ai_adoption");

export default defineConfig({ ...mainConfig, datasource: { url: target.href } });
