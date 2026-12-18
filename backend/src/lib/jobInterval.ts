// setInterval for background database jobs that goes quiet at night, so the database can scale to zero.
// By day a job runs at its normal interval. In quiet hours it runs at most once per quiet slot, and the slots are
// wall-clock aligned so all jobs wake the database TOGETHER instead of one after another.
// QUIET_HOURS="22-7" (India time, "off" disables), QUIET_INTERVAL_MINUTES=15.
const IST_OFFSET_MS = 330 * 60_000;
const BASE_TICK_MS = 60_000;
const MIN_GATED_MS = 10_000; // faster timers (tests, local experiments) are left exactly as asked

export function isQuietTime(at: number, hours = process.env.QUIET_HOURS ?? "22-7"): boolean {
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(hours.trim());
  if (!match) return false;
  const [from, to] = [Number(match[1]), Number(match[2])];
  const hour = new Date(at + IST_OFFSET_MS).getUTCHours();
  return from <= to ? hour >= from && hour < to : hour >= from || hour < to;
}

export const quietIntervalMs = (): number => (Number(process.env.QUIET_INTERVAL_MINUTES) || 15) * 60_000;

/** Decides, for each base tick, whether the job is due. `busy` keeps the normal pace even in quiet hours. */
export function dueChecker(normalMs: number, busy: () => boolean = () => false, startedAt = Date.now(), hours?: string) {
  let lastRun = startedAt;
  return (at: number): boolean => {
    const slotMs = quietIntervalMs();
    const tolerance = 1_000; // timers fire a few ms early or late
    const due =
      isQuietTime(at, hours) && !busy()
        ? // counted in whole slots, so slower jobs also land on a slot boundary
          Math.floor(at / slotMs) - Math.floor(lastRun / slotMs) >= Math.max(1, Math.round(normalMs / slotMs))
        : at - lastRun >= normalMs - tolerance;
    if (due) lastRun = at;
    return due;
  };
}

export function jobInterval(run: () => void, normalMs: number, busy?: () => boolean): NodeJS.Timeout {
  if (normalMs < MIN_GATED_MS) return setInterval(run, normalMs);
  const due = dueChecker(normalMs, busy);
  return setInterval(() => {
    if (due(Date.now())) run();
  }, Math.min(normalMs, BASE_TICK_MS));
}
