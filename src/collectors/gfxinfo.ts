import type { Adb } from '../lib/adb.ts';

/**
 * Frame stats from `dumpsys gfxinfo <pkg>`. These come from Android's own renderer (HWUI),
 * so they cover native Views/Compose and React Native. Flutter draws with its own engine
 * and is not counted here.
 */
export interface GfxStats {
  totalFrames: number;
  jankyFrames: number;
  jankyPercent: number;
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  missedVsync: number | null;
  highInputLatency: number | null;
  slowUiThread: number | null;
  slowBitmapUploads: number | null;
  slowDrawCommands: number | null;
  frameDeadlineMissed: number | null;
}

const num = (out: string, re: RegExp): number | null => {
  const m = out.match(re);
  return m?.[1] !== undefined ? Number(m[1]) : null;
};

/** Parses the app-wide summary at the top of the gfxinfo output. Returns null if no frames section. */
export function parseGfxinfo(out: string): GfxStats | null {
  const total = num(out, /^\s*Total frames rendered:\s*(\d+)/m);
  if (total === null) return null;
  const janky = out.match(/^\s*Janky frames:\s*(\d+)\s*\(([\d.]+)%\)/m);
  // With no frames, Android still prints percentiles, but they are meaningless.
  const pct = (re: RegExp) => (total > 0 ? num(out, re) : null);
  return {
    totalFrames: total,
    jankyFrames: janky ? Number(janky[1]) : 0,
    jankyPercent: janky ? Number(janky[2]) : 0,
    p50Ms: pct(/^\s*50th percentile:\s*(\d+)ms/m),
    p90Ms: pct(/^\s*90th percentile:\s*(\d+)ms/m),
    p95Ms: pct(/^\s*95th percentile:\s*(\d+)ms/m),
    p99Ms: pct(/^\s*99th percentile:\s*(\d+)ms/m),
    missedVsync: num(out, /^\s*Number Missed Vsync:\s*(\d+)/m),
    highInputLatency: num(out, /^\s*Number High input latency:\s*(\d+)/m),
    slowUiThread: num(out, /^\s*Number Slow UI thread:\s*(\d+)/m),
    slowBitmapUploads: num(out, /^\s*Number Slow bitmap uploads:\s*(\d+)/m),
    slowDrawCommands: num(out, /^\s*Number Slow issue draw commands:\s*(\d+)/m),
    frameDeadlineMissed: num(out, /^\s*Number Frame deadline missed:\s*(\d+)/m),
  };
}

/**
 * Cumulative frame-time histogram ("HISTOGRAM: 5ms=414 6ms=66 ..."), bucket upper bound in ms → frames.
 * The difference between two snapshots gives the histogram of just that time window.
 */
export function parseHistogram(out: string): Record<number, number> | null {
  const line = out.match(/^HISTOGRAM:(.*)$/m)?.[1];
  if (!line) return null;
  const hist: Record<number, number> = {};
  for (const m of line.matchAll(/(\d+)ms=(\d+)/g)) hist[Number(m[1])] = Number(m[2]);
  return hist;
}

/** Percentile from a histogram (bucket → count). Returns the bucket's upper bound in ms. */
export function histogramPercentile(hist: Record<number, number>, p: number): number | null {
  const buckets = Object.keys(hist).map(Number).sort((a, b) => a - b);
  const total = buckets.reduce((n, b) => n + (hist[b] ?? 0), 0);
  if (total === 0) return null;
  const target = (p / 100) * total;
  let seen = 0;
  for (const b of buckets) {
    seen += hist[b] ?? 0;
    if (seen >= target) return b;
  }
  return buckets.at(-1) ?? null;
}

export function diffHistogram(later: Record<number, number>, earlier: Record<number, number>): Record<number, number> {
  const out: Record<number, number> = {};
  for (const [b, n] of Object.entries(later)) out[Number(b)] = Math.max(0, n - (earlier[Number(b)] ?? 0));
  return out;
}

export async function resetGfxinfo(adb: Adb, pkg: string): Promise<void> {
  await adb.text(`dumpsys gfxinfo ${pkg} reset`);
}

/** One read of gfxinfo: summary counters plus the histogram, from the same output. */
export async function readGfxSnapshot(
  adb: Adb,
  pkg: string,
  timeoutMs = 20_000,
): Promise<{ stats: GfxStats | null; hist: Record<number, number> | null }> {
  const r = await adb.shell(`dumpsys gfxinfo ${pkg}`, timeoutMs);
  if (r.code !== 0) return { stats: null, hist: null };
  return { stats: parseGfxinfo(r.stdout), hist: parseHistogram(r.stdout) };
}

export async function readGfxinfo(adb: Adb, pkg: string): Promise<GfxStats | null> {
  return parseGfxinfo(await adb.text(`dumpsys gfxinfo ${pkg}`));
}
