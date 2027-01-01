import { diffHistogram, histogramPercentile } from '../collectors/gfxinfo.ts';
import type { ScreenMap } from '../project/store.ts';
import type { GfxPoint, Lifetime, SampleData } from '../run/sampler.ts';
import type { FailureRecord, RunMeta, StepRecord } from '../run/runner.ts';

/** Thresholds for calling memory growth a suspected leak. */
export const LEAK = {
  /** Caches fill up after a launch; growth in this first part of a lifetime is reported but not judged. */
  warmupMinutes: 2,
  /** The judged part (after warm-up) must be at least this long. */
  minMinutes: 4,
  /** Growth rate of the trend line. */
  minSlopeMbPerMin: 1,
  /** The lowest memory near the end must be this much above the lowest near the start. */
  minFloorRiseMb: 15,
};

/** A frame over this many ms at the phone's refresh rate counts as janky in the per-screen numbers. */
const frameBudgetMs = (hz: number | null) => 1000 / (hz && hz > 0 ? hz : 60);

/** The refresh rate the run really used: weak-phone mode caps the display (peak_refresh_rate), which sets the frame budget. */
export function runRefreshHz(meta: RunMeta): number | null {
  const device = meta.device.screen.refreshHz;
  const cap = Number(meta.settingsChanged?.find((c) => c.key === 'peak_refresh_rate')?.value);
  if (Number.isFinite(cap) && cap > 0) return device ? Math.min(device, cap) : cap;
  return device;
}

export interface FrameStats {
  frames: number;
  janky: number;
  jankyPct: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  p99Ms: number | null;
  slowUiThread: number;
  slowBitmapUploads: number;
  slowDrawCommands: number;
}

export interface ScreenStats {
  screen: string;
  name: string;
  visits: number;
  timeS: number;
  blocks: string[];
  frames: FrameStats;
  cpuAvgPct: number | null;
  /** Median change in RSS over one visit. */
  memPerVisitMb: number | null;
  memPerVisitMaxMb: number | null;
  failures: number;
  heavy: number | null;
  busy: number | null;
  quadrant: 'heavy+busy' | 'heavy+rare' | 'light+busy' | 'light+rare' | 'unscored';
  heavyReasons: string[];
  busyReasons: string[];
}

export interface LifetimeStats {
  pid: number;
  startT: number;
  endT: number;
  minutes: number;
  source: 'pss' | 'rss';
  startMb: number | null;
  endMb: number | null;
  peakMb: number | null;
  slopeMbPerMin: number | null;
  floorRiseMb: number | null;
  leakSuspected: boolean;
  reason: string;
  views: { start: number | null; end: number | null };
  activities: { start: number | null; end: number | null };
  graphicsMb: { start: number | null; end: number | null };
  /** After warm-up: how much the lowest reading of each memory part rose (MB), biggest first. Points at where growth is. */
  partsGrowthMb: { part: string; mb: number }[];
}

export interface Results {
  runId: string;
  generatedAt: string;
  totals: {
    durationS: number;
    steps: number;
    okSteps: number;
    failedSteps: number;
    skippedSteps: number;
    frames: FrameStats;
    cpuAvgPct: number | null;
    crashes: number;
    anrs: number;
    appProblems: number;
    testProblems: number;
    deviceProblems: number;
    restarts: number;
    /** Readings that failed or timed out, per signal. */
    sampleGaps: Record<string, number>;
    coldStartMedianMs: number | null;
    maxThermalStatus: number | null;
    maxSkinC: number | null;
    battery: { start: number | null; end: number | null };
  };
  screens: ScreenStats[];
  blocks: { block: string; runs: number; failures: number; avgS: number | null; quarantined: boolean }[];
  lifetimes: LifetimeStats[];
  series: {
    rss: [number, number][];
    pss: [number, number][];
    jankPct: [number, number][];
    thermal: [number, number][];
    /** Which screen the app was on: [startT, endT, screen]. */
    screenBands: [number, number, string][];
    restarts: number[];
  };
}

// ---------- helpers ----------

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const mb = (kb: number | null | undefined) => (kb === null || kb === undefined ? null : kb / 1024);

function slopePerMin(points: [number, number][]): number | null {
  if (points.length < 3) return null;
  const xs = points.map(([t]) => t / 60_000);
  const ys = points.map(([, v]) => v);
  const mx = mean(xs)!;
  const my = mean(ys)!;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i]! - mx) * (ys[i]! - my);
    den += (xs[i]! - mx) ** 2;
  }
  return den === 0 ? null : num / den;
}

function downsample<T>(xs: T[], max: number): T[] {
  if (xs.length <= max) return xs;
  const step = xs.length / max;
  return Array.from({ length: max }, (_, i) => xs[Math.floor(i * step)]!);
}

interface FrameAcc {
  frames: number;
  slowUi: number;
  slowBitmap: number;
  slowDraw: number;
  hist: Record<number, number>;
}
const emptyAcc = (): FrameAcc => ({ frames: 0, slowUi: 0, slowBitmap: 0, slowDraw: 0, hist: {} });

function addInterval(acc: FrameAcc, a: GfxPoint, b: GfxPoint): void {
  acc.frames += Math.max(0, b.stats.totalFrames - a.stats.totalFrames);
  acc.slowUi += Math.max(0, (b.stats.slowUiThread ?? 0) - (a.stats.slowUiThread ?? 0));
  acc.slowBitmap += Math.max(0, (b.stats.slowBitmapUploads ?? 0) - (a.stats.slowBitmapUploads ?? 0));
  acc.slowDraw += Math.max(0, (b.stats.slowDrawCommands ?? 0) - (a.stats.slowDrawCommands ?? 0));
  for (const [bucket, n] of Object.entries(diffHistogram(b.hist, a.hist))) acc.hist[Number(bucket)] = (acc.hist[Number(bucket)] ?? 0) + n;
}

function frameStats(acc: FrameAcc, budgetMs: number): FrameStats {
  const janky = Object.entries(acc.hist).reduce((n, [b, c]) => (Number(b) > budgetMs ? n + c : n), 0);
  const total = Object.values(acc.hist).reduce((a, b) => a + b, 0);
  return {
    frames: acc.frames,
    janky,
    jankyPct: total ? (janky / total) * 100 : null,
    p50Ms: histogramPercentile(acc.hist, 50),
    p90Ms: histogramPercentile(acc.hist, 90),
    p99Ms: histogramPercentile(acc.hist, 99),
    slowUiThread: acc.slowUi,
    slowBitmapUploads: acc.slowBitmap,
    slowDrawCommands: acc.slowDraw,
  };
}

// ---------- main ----------

export function analyze(meta: RunMeta, steps: StepRecord[], failures: FailureRecord[], data: SampleData, map: ScreenMap | null): Results {
  const budget = frameBudgetMs(runRefreshHz(meta));
  const timed = steps.filter((s) => s.startT !== null && s.endT !== null).sort((a, b) => a.startT! - b.startT!);
  const stepAt = (t: number) => timed.find((s) => t >= s.startT! && t < s.endT!) ?? null;
  const screenOf = (s: StepRecord) => s.step.screen ?? '(unknown)';

  // Frames: each interval between two snapshots of the same process goes to the step running at its midpoint.
  const perScreenFrames = new Map<string, FrameAcc>();
  const totalFrames = emptyAcc();
  const jankSeries: [number, number][] = [];
  for (let i = 1; i < data.gfx.length; i++) {
    const a = data.gfx[i - 1]!;
    const b = data.gfx[i]!;
    if (a.pid !== b.pid) continue;
    const mid = (a.t + b.t) / 2;
    const step = stepAt(mid);
    const interval = emptyAcc();
    addInterval(interval, a, b);
    if (step) {
      const key = screenOf(step);
      const acc = perScreenFrames.get(key) ?? emptyAcc();
      addInterval(acc, a, b);
      perScreenFrames.set(key, acc);
      addInterval(totalFrames, a, b);
    }
    const st = frameStats(interval, budget);
    // A window where nothing was drawn had no janky frames: plot 0 so the line only breaks where readings are missing.
    jankSeries.push([mid, interval.frames > 0 && st.jankyPct !== null ? st.jankyPct : 0]);
  }

  // CPU: each sample covers the interval before it.
  const cpuByScreen = new Map<string, number[]>();
  const cpuAll: number[] = [];
  for (const p of data.proc) {
    if (p.cpuPct === null) continue;
    const step = stepAt(p.t - 500);
    if (!step) continue;
    cpuAll.push(p.cpuPct);
    const list = cpuByScreen.get(screenOf(step)) ?? [];
    list.push(p.cpuPct);
    cpuByScreen.set(screenOf(step), list);
  }

  // Visits: consecutive steps on the same screen.
  const visits: { screen: string; startT: number; endT: number; blocks: Set<string> }[] = [];
  for (const s of timed) {
    const last = visits.at(-1);
    const screen = screenOf(s);
    if (last && last.screen === screen && s.startT! - last.endT < 5_000) {
      last.endT = s.endT!;
      if (s.step.kind === 'block') last.blocks.add(s.step.block);
    } else {
      visits.push({ screen, startT: s.startT!, endT: s.endT!, blocks: new Set(s.step.kind === 'block' ? [s.step.block] : []) });
    }
  }
  const rssAt = (t: number, dir: 'after' | 'before') => {
    const pts = data.proc.filter((p) => p.rssKb !== null);
    const p = dir === 'after' ? pts.find((x) => x.t >= t) : [...pts].reverse().find((x) => x.t <= t);
    return p ? { kb: p.rssKb!, pid: p.pid } : null;
  };

  const screenIds = new Set([...visits.map((v) => v.screen), ...(map?.screens.map((s) => s.id) ?? [])]);
  const screens: ScreenStats[] = [];
  for (const id of screenIds) {
    const vs = visits.filter((v) => v.screen === id);
    if (!vs.length) continue;
    const deltas: number[] = [];
    for (const v of vs) {
      const a = rssAt(v.startT, 'after');
      const b = rssAt(v.endT, 'before');
      if (a && b && a.pid === b.pid) deltas.push((b.kb - a.kb) / 1024);
    }
    const def = map?.screens.find((s) => s.id === id);
    const heavy = def?.heavy?.score ?? null;
    const busy = def?.busy?.score ?? null;
    const quadrant: ScreenStats['quadrant'] =
      heavy === null || busy === null ? 'unscored' : `${heavy >= 0.5 ? 'heavy' : 'light'}+${busy >= 0.5 ? 'busy' : 'rare'}` as ScreenStats['quadrant'];
    screens.push({
      screen: id,
      name: def?.name ?? id,
      visits: vs.length,
      timeS: vs.reduce((n, v) => n + (v.endT - v.startT) / 1000, 0),
      blocks: [...new Set(vs.flatMap((v) => [...v.blocks]))],
      frames: frameStats(perScreenFrames.get(id) ?? emptyAcc(), budget),
      cpuAvgPct: mean(cpuByScreen.get(id) ?? []),
      memPerVisitMb: median(deltas),
      memPerVisitMaxMb: deltas.length ? Math.max(...deltas) : null,
      failures: failures.filter((f) => f.screen === id).length,
      heavy,
      busy,
      quadrant,
      heavyReasons: def?.heavy?.reasons ?? [],
      busyReasons: def?.busy?.reasons ?? [],
    });
  }
  const quadrantOrder = { 'heavy+busy': 0, 'heavy+rare': 1, 'light+busy': 2, 'light+rare': 3, unscored: 4 };
  screens.sort((a, b) => quadrantOrder[a.quadrant] - quadrantOrder[b.quadrant] || (b.frames.jankyPct ?? 0) - (a.frames.jankyPct ?? 0) || b.timeS - a.timeS);

  // Blocks.
  const blockNames = new Set(steps.flatMap((s) => (s.step.kind === 'block' ? [s.step.block] : [])));
  const blocks = [...blockNames].map((block) => {
    const runs = steps.filter((s) => s.step.kind === 'block' && s.step.block === block && s.status !== 'skipped');
    const durations = runs.filter((s) => s.startT !== null && s.endT !== null).map((s) => (s.endT! - s.startT!) / 1000);
    return {
      block,
      runs: runs.length,
      failures: runs.filter((s) => s.status === 'failed').length,
      avgS: mean(durations),
      quarantined: failures.some((f) => f.block === block && f.quarantined),
    };
  });

  const lifetimes = data.lifetimes.map((l) => lifetimeStats(l, data));

  const bands: [number, number, string][] = visits.map((v) => [v.startT, v.endT, v.screen]);
  const startT = data.proc[0]?.t ?? Date.parse(meta.startedAt);
  const endT = data.proc.at(-1)?.t ?? Date.parse(meta.endedAt ?? meta.startedAt);

  return {
    runId: meta.id,
    generatedAt: new Date().toISOString(),
    totals: {
      durationS: Math.round((endT - startT) / 1000),
      steps: steps.length,
      okSteps: steps.filter((s) => s.status === 'ok').length,
      failedSteps: steps.filter((s) => s.status === 'failed').length,
      skippedSteps: steps.filter((s) => s.status === 'skipped').length,
      frames: frameStats(totalFrames, budget),
      cpuAvgPct: mean(cpuAll),
      crashes: meta.events.filter((e) => e.type === 'crash').length,
      anrs: meta.events.filter((e) => e.type === 'anr').length,
      appProblems: failures.filter((f) => f.category === 'app').length,
      testProblems: failures.filter((f) => f.category === 'test').length,
      deviceProblems: failures.filter((f) => f.category === 'device').length,
      restarts: Math.max(0, data.lifetimes.length - 1),
      sampleGaps: (data.gaps ?? []).reduce<Record<string, number>>((m, g) => ((m[g.signal] = (m[g.signal] ?? 0) + 1), m), {}),
      coldStartMedianMs: median(meta.coldStartMs),
      maxThermalStatus: data.thermal.reduce<number | null>((m, t) => (t.status === null ? m : Math.max(m ?? 0, t.status)), null),
      maxSkinC: data.thermal.reduce<number | null>((m, t) => (t.skinC === null ? m : Math.max(m ?? -Infinity, t.skinC)), null),
      battery: { start: data.battery[0]?.level ?? null, end: data.battery.at(-1)?.level ?? null },
    },
    screens,
    blocks,
    lifetimes,
    series: {
      rss: downsample(data.proc.filter((p) => p.rssKb !== null).map((p) => [p.t, p.rssKb! / 1024] as [number, number]), 800),
      pss: data.mem.filter((m) => m.mem.totalPssKb !== null).map((m) => [m.t, m.mem.totalPssKb! / 1024] as [number, number]),
      jankPct: downsample(jankSeries, 800),
      thermal: data.thermal.filter((t) => t.skinC !== null).map((t) => [t.t, t.skinC!] as [number, number]),
      screenBands: bands,
      restarts: data.lifetimes.slice(1).map((l) => l.startT),
    },
  };
}

function lifetimeStats(l: Lifetime, data: SampleData): LifetimeStats {
  const end = l.endT ?? data.proc.at(-1)?.t ?? l.startT;
  const inLife = <T extends { t: number; pid: number }>(xs: T[]) => xs.filter((x) => x.pid === l.pid && x.t >= l.startT && x.t <= end);
  const mems = inLife(data.mem);
  const procs = inLife(data.proc);
  const usePss = mems.filter((m) => m.mem.totalPssKb !== null).length >= 3;
  const points: [number, number][] = usePss
    ? mems.filter((m) => m.mem.totalPssKb !== null).map((m) => [m.t, m.mem.totalPssKb! / 1024])
    : procs.filter((p) => p.rssKb !== null).map((p) => [p.t, p.rssKb! / 1024]);
  const minutes = (end - l.startT) / 60_000;
  // Judge only what comes after the warm-up: image and network caches fill quickly after a launch and then level off.
  const judgeFrom = l.startT + LEAK.warmupMinutes * 60_000;
  const judged = points.filter(([t]) => t >= judgeFrom);
  const judgedMinutes = Math.max(0, (end - judgeFrom) / 60_000);
  const warmupRise = judged.length && points.length ? judged[0]![1] - points[0]![1] : null;
  const slope = slopePerMin(judged);
  const quarter = Math.max(1, Math.floor(judged.length / 4));
  const floorStart = judged.length ? Math.min(...judged.slice(0, quarter).map(([, v]) => v)) : null;
  const floorEnd = judged.length ? Math.min(...judged.slice(-quarter).map(([, v]) => v)) : null;
  const floorRise = floorStart !== null && floorEnd !== null ? floorEnd - floorStart : null;
  const signed = (n: number, d = 0) => `${n >= 0 ? '+' : ''}${n.toFixed(d)}`;
  const warmNote = warmupRise !== null ? ` Warm-up (first ${LEAK.warmupMinutes} min): ${signed(warmupRise)} MB.` : '';

  // Which part grew: compare the lowest reading of each part in the first and last quarter after warm-up.
  const judgedMems = mems.filter((m) => m.t >= judgeFrom);
  const q = Math.max(1, Math.floor(judgedMems.length / 4));
  const partFloor = (xs: typeof judgedMems, key: 'javaHeapKb' | 'nativeHeapKb' | 'graphicsKb') => {
    const v = xs.map((m) => m.mem[key]).filter((n): n is number => n !== null);
    return v.length ? Math.min(...v) / 1024 : null;
  };
  const partsGrowthMb = judgedMems.length >= 4
    ? ([['native heap', 'nativeHeapKb'], ['Java heap', 'javaHeapKb'], ['graphics', 'graphicsKb']] as const)
        .map(([part, key]) => {
          const a = partFloor(judgedMems.slice(0, q), key);
          const b = partFloor(judgedMems.slice(-q), key);
          return { part, mb: a !== null && b !== null ? b - a : 0 };
        })
        .sort((x, y) => y.mb - x.mb)
    : [];
  const grewMost = partsGrowthMb[0] && partsGrowthMb[0].mb >= 5 ? ` Mostly ${partsGrowthMb[0].part} (+${partsGrowthMb[0].mb.toFixed(0)} MB).` : '';

  let leakSuspected = false;
  let reason: string;
  if (judgedMinutes < LEAK.minMinutes)
    reason = `Too short to judge (${minutes.toFixed(1)} min; needs ${LEAK.warmupMinutes + LEAK.minMinutes}+ in one app process).`;
  else if (slope === null || floorRise === null || judged.length < 3) reason = 'Not enough memory samples.';
  else if (slope >= LEAK.minSlopeMbPerMin && floorRise >= LEAK.minFloorRiseMb) {
    leakSuspected = true;
    reason = `Memory keeps rising after warm-up: ${signed(slope, 1)} MB/min, and the lowest point near the end is ${floorRise.toFixed(0)} MB higher than after warm-up.${grewMost}${warmNote}`;
  } else reason = `Steady after warm-up: trend ${signed(slope, 1)} MB/min, floor change ${signed(floorRise)} MB.${warmNote}`;

  const firstMem = mems[0]?.mem;
  const lastMem = mems.at(-1)?.mem;
  return {
    pid: l.pid,
    startT: l.startT,
    endT: end,
    minutes,
    source: usePss ? 'pss' : 'rss',
    startMb: points[0]?.[1] ?? null,
    endMb: points.at(-1)?.[1] ?? null,
    peakMb: points.length ? Math.max(...points.map(([, v]) => v)) : null,
    slopeMbPerMin: slope,
    floorRiseMb: floorRise,
    leakSuspected,
    reason,
    views: { start: firstMem?.views ?? null, end: lastMem?.views ?? null },
    activities: { start: firstMem?.activities ?? null, end: lastMem?.activities ?? null },
    graphicsMb: { start: mb(firstMem?.graphicsKb), end: mb(lastMem?.graphicsKb) },
    partsGrowthMb,
  };
}
