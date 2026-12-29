import { isAiAdoption } from "../modules/workspace/workspace.context.js";

// AI Adoption's lines are marked, so its problems can be found on their own. Main CRM lines are unchanged.
const side = (): string => (isAiAdoption() ? "[ai_adoption] " : "");

export const logger = {
  info: (message: string) => console.log(`[INFO] ${side()}${new Date().toISOString()}: ${message}`),
  // The optional error is only passed through when given - otherwise console.error would print a
  // trailing "undefined" after the message.
  error: (message: string, error?: any) => {
    const line = `[ERROR] ${side()}${new Date().toISOString()}: ${message}`;
    if (error === undefined) console.error(line);
    else console.error(line, error);
  },
  warn: (message: string) => console.warn(`[WARN] ${side()}${new Date().toISOString()}: ${message}`),
};
