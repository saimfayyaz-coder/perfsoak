import type { Adb } from '../lib/adb.ts';

/**
 * Cheap per-second sample read straight from /proc: resident memory and CPU ticks.
 * Much lighter than dumpsys meminfo, so it can run every second without disturbing the app.
 */
export interface ProcSample {
  /** Device uptime in seconds when sampled (from /proc/uptime). */
  uptimeS: number;
  /** user + system CPU time of the process, in clock ticks. */
  cpuTicks: number;
  rssKb: number | null;
  threads: number | null;
}

const MARK = '@@perfsoak@@';

export function parseProcSample(out: string): ProcSample | null {
  const [statPart, statusPart, uptimePart] = out.split(MARK);
  if (!statPart || !uptimePart) return null;
  // The process name in /proc/<pid>/stat is in parentheses and may contain spaces.
  const afterName = statPart.slice(statPart.lastIndexOf(')') + 2).trim().split(/\s+/);
  // Fields after the name start at field 3 (state); utime is field 14, stime field 15.
  const utime = Number(afterName[11]);
  const stime = Number(afterName[12]);
  const uptimeS = Number(uptimePart.trim().split(/\s+/)[0]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime) || !Number.isFinite(uptimeS)) return null;
  const rss = statusPart?.match(/VmRSS:\s+(\d+)\s*kB/)?.[1];
  const threads = statusPart?.match(/Threads:\s+(\d+)/)?.[1];
  return {
    uptimeS,
    cpuTicks: utime + stime,
    rssKb: rss !== undefined ? Number(rss) : null,
    threads: threads !== undefined ? Number(threads) : null,
  };
}

export async function readProcSample(adb: Adb, pid: number): Promise<ProcSample | null> {
  const r = await adb.shell(
    `cat /proc/${pid}/stat; echo ${MARK}; cat /proc/${pid}/status; echo ${MARK}; cat /proc/uptime`,
  );
  return r.code === 0 ? parseProcSample(r.stdout) : null;
}

/**
 * pidof + /proc read in one adb call (each adb round trip costs ~150 ms).
 * Returns pid null when the app is not running.
 */
export async function readProcByPackage(
  adb: Adb,
  pkg: string,
  timeoutMs = 20_000,
): Promise<{ pid: number | null; sample: ProcSample | null; error?: string }> {
  const r = await adb.shell(
    // pidof can list several pids while an old process is dying: keep the first.
    `p=$(pidof ${pkg}); p=\${p%% *}; echo "PID:$p"; [ -n "$p" ] && { cat /proc/$p/stat; echo ${MARK}; cat /proc/$p/status; echo ${MARK}; cat /proc/uptime; }`,
    timeoutMs,
  );
  // A failed read says nothing about the pid: report it instead of pretending the app is gone.
  if (r.error) return { pid: null, sample: null, error: r.error };
  const pidText = r.stdout.match(/^PID:(\d*)/m)?.[1];
  const pid = pidText ? Number(pidText.split(/\s+/)[0]) : null;
  if (!pid) return { pid: null, sample: null };
  return { pid, sample: parseProcSample(r.stdout.slice(r.stdout.indexOf('\n') + 1)) };
}

/** CPU use between two samples, as % of one core (can exceed 100 on multi-core work). */
export function cpuPercent(prev: ProcSample, next: ProcSample, clockTicksPerS = 100): number | null {
  const dt = next.uptimeS - prev.uptimeS;
  if (dt <= 0) return null;
  return ((next.cpuTicks - prev.cpuTicks) / clockTicksPerS / dt) * 100;
}
