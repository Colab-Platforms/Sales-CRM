import { monitorEventLoopDelay } from "node:perf_hooks";
import { describeError } from "@/utils/safeError.js";

// Evidence for "the server could not be reached": lines in the host's log that show whether the process restarted, crashed, froze (a blocked event loop answers nothing, health checks included) or was
// running out of memory. Observation only: nothing here changes how the process behaves - in particular a crash still crashes (uncaughtExceptionMonitor does not handle the exception).

export const STALL_MS = 1_000;
export const HIGH_MEMORY_MB = 400;
const CHECK_EVERY_MS = 15_000;
const MEMORY_LOG_EVERY_MS = 5 * 60_000;

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

export function startProcessDiagnostics({ log = (line: string) => console.log(line), activeRequests = () => 0, commit = process.env.RENDER_GIT_COMMIT ?? null }: { log?: (line: string) => void; activeRequests?: () => number; commit?: string | null } = {}) {
  const line = (event: string, data: Record<string, unknown> = {}) => log(`[process] ${JSON.stringify({ event, at: new Date().toISOString(), pid: process.pid, uptimeSeconds: Math.round(process.uptime()), rssMb: mb(process.memoryUsage().rss), heapMb: mb(process.memoryUsage().heapUsed), activeRequests: activeRequests(), ...data })}`);
  line("start", { commit: commit?.slice(0, 12) ?? null, node: process.version });

  const onCrash = (error: unknown, origin: string) => line("crash", { origin, error: describeError(error) });
  process.on("uncaughtExceptionMonitor", onCrash);
  const onSignal = () => line("sigterm");
  process.once("SIGTERM", onSignal);

  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let lastMemoryLog = 0;
  const timer = setInterval(() => {
    const worst = Math.round(delay.max / 1e6);
    delay.reset();
    if (worst >= STALL_MS) line("event-loop-stall", { stallMs: worst });
    if (mb(process.memoryUsage().rss) >= HIGH_MEMORY_MB && Date.now() - lastMemoryLog >= MEMORY_LOG_EVERY_MS) {
      lastMemoryLog = Date.now();
      line("high-memory");
    }
  }, CHECK_EVERY_MS);
  timer.unref();

  return {
    stop(): void {
      clearInterval(timer);
      delay.disable();
      process.removeListener("uncaughtExceptionMonitor", onCrash);
      process.removeListener("SIGTERM", onSignal);
    },
  };
}
