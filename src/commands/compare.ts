import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { heading, info, printJson, warn } from '../lib/out.ts';
import { store } from '../project/store.ts';
import type { Results } from '../report/analyze.ts';
import type { RunMeta } from '../run/runner.ts';

function load(runsDir: string, id: string): { meta: RunMeta; results: Results } {
  const dir = existsSync(id) ? resolve(id) : join(runsDir, id);
  const results = join(dir, 'results.json');
  if (!existsSync(results)) throw new Error(`No results.json in ${dir}. Run \`perfsoak report --run ${id}\` first.`);
  return { meta: JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')), results: JSON.parse(readFileSync(results, 'utf8')) };
}

const d = (a: number | null, b: number | null) => (a === null || b === null ? null : b - a);
const fmt = (v: number | null, digits = 1, unit = '') => (v === null ? '–' : `${v >= 0 ? '+' : ''}${v.toFixed(digits)}${unit}`);

/** Per-screen differences between two runs (B compared with A). Warns when they are not comparable. */
export function compare(o: { project?: string; a: string; b: string; json: boolean }): number {
  const s = store(o.project);
  const A = load(s.runs, o.a);
  const B = load(s.runs, o.b);

  const warnings: string[] = [];
  if (A.meta.device.model !== B.meta.device.model || A.meta.device.serial !== B.meta.device.serial) {
    warnings.push(`Different phones: ${A.meta.device.model} vs ${B.meta.device.model}. Differences may come from the phone, not the app.`);
  }
  if (A.meta.package !== B.meta.package) warnings.push(`Different packages: ${A.meta.package} vs ${B.meta.package}.`);
  if (A.meta.app.versionCode !== B.meta.app.versionCode || A.meta.app.versionName !== B.meta.app.versionName) {
    warnings.push(`App versions differ: ${A.meta.app.versionName} (${A.meta.app.versionCode}) vs ${B.meta.app.versionName} (${B.meta.app.versionCode}) — expected when comparing builds.`);
  }
  if (A.meta.mode !== B.meta.mode) warnings.push(`Different modes: ${A.meta.mode} vs ${B.meta.mode}. Guest and logged-in runs load different content.`);
  if (A.meta.clean !== B.meta.clean) warnings.push('One run started clean, the other kept the session (warm caches).');
  if (A.meta.weak !== B.meta.weak) warnings.push('Only one run used weak-phone mode.');
  if (A.meta.app.debuggable !== B.meta.app.debuggable) warnings.push('One run used a debug build.');
  if (A.meta.seed !== B.meta.seed || A.meta.journey?.name !== B.meta.journey?.name) {
    warnings.push(`Different journeys or seeds (${A.meta.journey?.name}/${A.meta.seed} vs ${B.meta.journey?.name}/${B.meta.seed}): screens got different work.`);
  }

  const ids = [...new Set([...A.results.screens.map((x) => x.screen), ...B.results.screens.map((x) => x.screen)])];
  const screens = ids.map((id) => {
    const a = A.results.screens.find((x) => x.screen === id) ?? null;
    const b = B.results.screens.find((x) => x.screen === id) ?? null;
    return {
      screen: id,
      jankyPct: { a: a?.frames.jankyPct ?? null, b: b?.frames.jankyPct ?? null, change: d(a?.frames.jankyPct ?? null, b?.frames.jankyPct ?? null) },
      p99Ms: { a: a?.frames.p99Ms ?? null, b: b?.frames.p99Ms ?? null, change: d(a?.frames.p99Ms ?? null, b?.frames.p99Ms ?? null) },
      memPerVisitMb: { a: a?.memPerVisitMb ?? null, b: b?.memPerVisitMb ?? null, change: d(a?.memPerVisitMb ?? null, b?.memPerVisitMb ?? null) },
      cpuAvgPct: { a: a?.cpuAvgPct ?? null, b: b?.cpuAvgPct ?? null, change: d(a?.cpuAvgPct ?? null, b?.cpuAvgPct ?? null) },
      failures: { a: a?.failures ?? 0, b: b?.failures ?? 0 },
    };
  });
  const ta = A.results.totals;
  const tb = B.results.totals;
  const totals = {
    jankyPct: d(ta.frames.jankyPct, tb.frames.jankyPct),
    p99Ms: d(ta.frames.p99Ms, tb.frames.p99Ms),
    crashes: tb.crashes - ta.crashes,
    anrs: tb.anrs - ta.anrs,
    coldStartMs: d(ta.coldStartMedianMs, tb.coldStartMedianMs),
    memTrendMbPerMin: d(judgedSlope(A.results), judgedSlope(B.results)),
  };

  if (o.json) {
    printJson({ a: A.meta.id, b: B.meta.id, warnings, totals, screens });
    return 0;
  }
  heading(`Compare  A: ${A.meta.id}\n         B: ${B.meta.id}`);
  for (const w of warnings) warn(w);
  heading('Overall (B − A)');
  info(`janky ${fmt(totals.jankyPct, 1, ' pts')}, p99 ${fmt(totals.p99Ms, 0, ' ms')}, crashes ${fmt(totals.crashes, 0)}, ANRs ${fmt(totals.anrs, 0)}, cold start ${fmt(totals.coldStartMs, 0, ' ms')}, memory trend ${totals.memTrendMbPerMin === null ? '– (a run too short to judge)' : fmt(totals.memTrendMbPerMin, 2, ' MB/min')}`);
  heading('Per screen (B − A)');
  for (const x of screens) {
    info(
      `${x.screen.padEnd(18)} janky ${fmt(x.jankyPct.change, 1, ' pts').padStart(10)}  p99 ${fmt(x.p99Ms.change, 0, ' ms').padStart(8)}  mem/visit ${fmt(x.memPerVisitMb.change, 1, ' MB').padStart(9)}  cpu ${fmt(x.cpuAvgPct.change, 0, '%').padStart(6)}  failures ${x.failures.a}→${x.failures.b}`,
    );
  }
  info('\nPositive janky, p99, memory or CPU numbers mean B is worse.');
  return 0;
}

/** Memory trend of the last app process long enough to judge, or null. */
function judgedSlope(r: { lifetimes: { slopeMbPerMin: number | null; reason: string }[] }): number | null {
  const l = [...r.lifetimes].reverse().find((x) => !x.reason.startsWith('Too short') && x.slopeMbPerMin !== null);
  return l?.slopeMbPerMin ?? null;
}
