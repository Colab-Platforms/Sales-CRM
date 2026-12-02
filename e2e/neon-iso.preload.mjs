// The app talks to Postgres through the Neon websocket driver; the isolated database sits behind a websocket proxy (default 127.0.0.1:5545). Loaded with node --import, and by seed.mjs.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../backend");
const { neonConfig } = await import(pathToFileURL(path.join(backend, "node_modules/@neondatabase/serverless/index.mjs")).href);
neonConfig.useSecureWebSocket = false;
neonConfig.pipelineConnect = false;
neonConfig.pipelineTLS = false;
neonConfig.wsProxy = () => process.env.E2E_WS_PROXY ?? "127.0.0.1:5545/v1";
