import { writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { LEAK, runRefreshHz, type Results, type ScreenStats } from './analyze.ts';
import type { FailureRecord, RunMeta, StepRecord } from '../run/runner.ts';

/** Self-contained HTML report: no external assets, works offline, light and dark mode. */

const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const num = (v: number | null | undefined, digits = 1, unit = '') => (v === null || v === undefined || !Number.isFinite(v) ? '–' : `${v.toFixed(digits)}${unit}`);
const signed = (v: number | null | undefined, digits = 1, unit = '') => (v === null || v === undefined ? '–' : `${v >= 0 ? '+' : ''}${v.toFixed(digits)}${unit}`);

// ---------- charts (inline SVG + a small hover script) ----------

interface Series {
  name: string;
  /** CSS variable holding the series color. */
  color: string;
  points: [number, number][];
  /** Draw dots as well as the line (for sparse series). */
  dots?: boolean;
}

interface ChartSpec {
  id: string;
  title: string;
  unit: string;
  series: Series[];
  t0: number;
  t1: number;
  bands?: [number, number, string][];
  markers?: { t: number; label: string }[];
  /** Force the y range to start at zero. */
  zero?: boolean;
  /** Smallest y range to show, so a nearly flat line is not stretched into noise (e.g. 2 °C). */
  minSpan?: number;
  height?: number;
}

const W = 960;
const PAD = { l: 52, r: 16, t: 12, b: 30 };

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

/** Round y-axis ticks (1, 2, 2.5 or 5 × 10^k apart) covering lo..hi. */
function niceTicks(lo: number, hi: number, target = 4): { min: number; max: number; step: number; ticks: number[] } {
  const raw = (hi - lo) / target || 1;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * p >= raw) ?? 10) * p;
  const min = Math.floor(lo / step + 1e-9) * step;
  const max = Math.ceil(hi / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = min; v <= max + step / 2; v += step) ticks.push(Number(v.toFixed(6)));
  return { min, max: Math.max(max, min + step), step, ticks };
}

/** Points further apart than this are not joined: the line breaks where data is missing. */
function gapThreshold(points: [number, number][]): number {
  const steps = points.slice(1).map(([t], i) => t - points[i]![0]).sort((p, q) => p - q);
  const median = steps[Math.floor(steps.length / 2)] ?? 0;
  return Math.max(10_000, median * 3);
}

function chart(c: ChartSpec): string {
  const H = c.height ?? 240;
  const all = c.series.flatMap((s) => s.points.map(([, v]) => v));
  if (!all.length) return `<p class="muted">No data for this chart.</p>`;
  let lo = c.zero ? 0 : Math.min(...all);
  let hi = Math.max(...all);
  const minSpan = c.minSpan ?? 0;
  if (hi - lo < minSpan) {
    const mid = (hi + lo) / 2;
    lo = c.zero ? 0 : Math.max(0, mid - minSpan / 2);
    hi = lo + minSpan;
  }
  if (c.zero) hi = niceMax(hi * 1.05);
  else {
    const pad = (hi - lo) * 0.05;
    lo = Math.max(0, lo - pad);
    hi = hi + pad;
  }
  const nt = niceTicks(lo, hi);
  const yMin = nt.min;
  const yMax = nt.max;
  const decimals = nt.step >= 1 ? 0 : nt.step >= 0.1 ? 1 : 2;
  const span = Math.max(1, c.t1 - c.t0);
  const x = (t: number) => PAD.l + ((t - c.t0) / span) * (W - PAD.l - PAD.r);
  const y = (v: number) => PAD.t + (1 - (v - yMin) / (yMax - yMin || 1)) * (H - PAD.t - PAD.b);

  const ticksY = nt.ticks;
  const minutes = span / 60_000;
  const stepMin = minutes <= 10 ? 1 : minutes <= 20 ? 2 : minutes <= 40 ? 5 : minutes <= 60 ? 10 : 30;
  const ticksX: number[] = [];
  for (let m = 0; m <= minutes + 1e-9; m += stepMin) ticksX.push(c.t0 + m * 60_000);

  const bands = (c.bands ?? [])
    .map(([a, b, name], i) => `<rect class="band${i % 2}" x="${x(a).toFixed(1)}" y="${PAD.t}" width="${Math.max(0.5, x(b) - x(a)).toFixed(1)}" height="${H - PAD.t - PAD.b}"><title>${esc(name)}</title></rect>`)
    .join('');
  const grid = ticksY.map((v) => `<line class="grid" x1="${PAD.l}" x2="${W - PAD.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text class="tick" x="${PAD.l - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${v.toFixed(decimals)}</text>`).join('');
  const xt = ticksX.map((t) => `<text class="tick" x="${x(t).toFixed(1)}" y="${H - 8}" text-anchor="middle">${Math.round((t - c.t0) / 60_000)}m</text>`).join('');
  const markers = (c.markers ?? [])
    .map((m) => `<line class="marker" x1="${x(m.t).toFixed(1)}" x2="${x(m.t).toFixed(1)}" y1="${PAD.t}" y2="${H - PAD.b}"/><text class="marker-label" x="${(x(m.t) + 4).toFixed(1)}" y="${PAD.t + 12}">${esc(m.label)}</text>`)
    .join('');
  const lines = c.series
    .map((s) => {
      if (!s.points.length) return '';
      const gapMs = gapThreshold(s.points);
      const d = s.points
        .map(([t, v], i) => `${i && t - s.points[i - 1]![0] <= gapMs ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`)
        .join('');
      const dots = s.dots ? s.points.map(([t, v]) => `<circle cx="${x(t).toFixed(1)}" cy="${y(v).toFixed(1)}" r="4" style="fill:var(${s.color})" class="dot"/>`).join('') : '';
      return `<path d="${d}" fill="none" style="stroke:var(${s.color})" class="line"/>${dots}`;
    })
    .join('');
  // Direct labels at the right end of each line (<= 4 series).
  const labels =
    c.series.length > 1
      ? c.series
          .filter((s) => s.points.length)
          .map((s) => {
            const [t, v] = s.points.at(-1)!;
            return `<text class="direct" x="${Math.min(W - PAD.r - 4, x(t) - 4).toFixed(1)}" y="${(y(v) - 8).toFixed(1)}" text-anchor="end">${esc(s.name)}</text>`;
          })
          .join('')
      : '';
  const legend =
    c.series.length > 1
      ? `<div class="legend">${c.series.map((s) => `<span><i style="background:var(${s.color})"></i>${esc(s.name)}</span>`).join('')}</div>`
      : '';
  const data = JSON.stringify({
    t0: c.t0,
    span,
    yMin,
    yMax,
    unit: c.unit,
    plot: { l: PAD.l, r: PAD.r, t: PAD.t, b: PAD.b, w: W, h: H },
    series: c.series.map((s) => ({ name: s.name, color: s.color, points: s.points })),
    bands: c.bands ?? [],
  });
  return `<figure class="chart">
  <figcaption>${esc(c.title)} <span class="muted">(${esc(c.unit)})</span></figcaption>${legend}
  <div class="plot" data-chart='${esc(data)}'>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(c.title)}">${bands}${grid}${xt}${markers}${lines}${labels}
      <line class="crosshair" x1="0" x2="0" y1="${PAD.t}" y2="${H - PAD.b}" visibility="hidden"/>
    </svg>
    <div class="tooltip" hidden></div>
  </div>
</figure>`;
}

const HOVER_SCRIPT = `
document.querySelectorAll('.plot[data-chart]').forEach((el) => {
  const c = JSON.parse(el.dataset.chart);
  const svg = el.querySelector('svg');
  const cross = svg.querySelector('.crosshair');
  const tip = el.querySelector('.tooltip');
  const plotW = c.plot.w - c.plot.l - c.plot.r;
  const nearest = (pts, t) => {
    let best = null;
    for (const p of pts) if (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
    return best;
  };
  el.addEventListener('mousemove', (e) => {
    const r = svg.getBoundingClientRect();
    const sx = ((e.clientX - r.left) / r.width) * c.plot.w;
    if (sx < c.plot.l || sx > c.plot.w - c.plot.r) { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; return; }
    const t = c.t0 + ((sx - c.plot.l) / plotW) * c.span;
    cross.setAttribute('x1', sx); cross.setAttribute('x2', sx); cross.setAttribute('visibility', 'visible');
    const band = c.bands.find((b) => t >= b[0] && t < b[1]);
    const rows = c.series.map((s) => {
      const p = nearest(s.points, t);
      return p ? '<div><i style="background:var(' + s.color + ')"></i>' + s.name + ': <b>' + p[1].toFixed(1) + ' ' + c.unit + '</b></div>' : '';
    }).join('');
    tip.innerHTML = '<div class="tt-head">' + ((t - c.t0) / 60000).toFixed(1) + ' min' + (band ? ' · ' + band[2] : '') + '</div>' + rows;
    tip.hidden = false;
    const left = e.clientX - el.getBoundingClientRect().left;
    tip.style.left = Math.min(left + 14, el.clientWidth - tip.offsetWidth - 4) + 'px';
  });
  el.addEventListener('mouseleave', () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; });
});
`;

// ---------- page ----------

const CSS = `
.viz-root { color-scheme: light; --surface-0:#f7f7f5; --surface-1:#ffffff; --border:#e3e3e0; --text-primary:#191919; --text-secondary:#666666;
  --grid:#ececea; --band-a:#f3f3f1; --band-b:#fafaf9; --series-1:#257de0; --series-2:#f47230;
  --good:#0aac23; --warning:#fbb315; --serious:#f18a59; --critical:#dc3c3d; --bar:#84b9f3; }
@media (prefers-color-scheme: dark) { :root:where(:not([data-theme="light"])) .viz-root { color-scheme: dark; --surface-0:#111111; --surface-1:#191919;
  --border:#2e2e2e; --text-primary:#efefef; --text-secondary:#9c9c9c; --grid:#2a2a2a; --band-a:#1f1f1f; --band-b:#191919;
  --series-1:#338ced; --series-2:#e76624; --bar:#1757ac; } }
:root[data-theme="dark"] .viz-root { color-scheme: dark; --surface-0:#111111; --surface-1:#191919; --border:#2e2e2e; --text-primary:#efefef;
  --text-secondary:#9c9c9c; --grid:#2a2a2a; --band-a:#1f1f1f; --band-b:#191919; --series-1:#338ced; --series-2:#e76624; --bar:#1757ac; }
* { box-sizing: border-box; }
body { margin:0; }
.viz-root { background:var(--surface-0); color:var(--text-primary); font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; min-height:100vh; }
main { max-width:1040px; margin:0 auto; padding:32px 20px 64px; }
h1 { font-size:24px; margin:0 0 4px; } h2 { font-size:18px; margin:40px 0 12px; } h3 { font-size:15px; margin:20px 0 8px; }
.muted { color:var(--text-secondary); }
.card { background:var(--surface-1); border:1px solid var(--border); border-radius:10px; padding:16px 18px; }
.tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(128px,1fr)); gap:10px; margin-top:20px; }
.tile .label { color:var(--text-secondary); font-size:12px; } .tile .value { font-size:24px; font-weight:600; margin-top:2px; } .tile .sub { color:var(--text-secondary); font-size:12px; }
table { width:100%; border-collapse:collapse; background:var(--surface-1); border:1px solid var(--border); border-radius:10px; overflow:hidden; }
th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--border); vertical-align:top; }
th { font-size:12px; color:var(--text-secondary); font-weight:600; } td.n, th.n { text-align:right; font-variant-numeric:tabular-nums; }
tr:last-child td { border-bottom:0; }
.bar { display:inline-block; height:8px; border-radius:0 4px 4px 0; background:var(--bar); vertical-align:middle; margin-right:6px; }
.tag { display:inline-block; font-size:11px; padding:1px 7px; border-radius:999px; border:1px solid var(--border); color:var(--text-secondary); white-space:nowrap; }
.status { display:inline-flex; align-items:center; gap:6px; font-weight:600; }
.status::before { content:""; width:10px; height:10px; border-radius:50%; background:var(--dot); }
.s-good { --dot:var(--good); } .s-warning { --dot:var(--warning); } .s-serious { --dot:var(--serious); } .s-critical { --dot:var(--critical); }
.chart { margin:0 0 20px; background:var(--surface-1); border:1px solid var(--border); border-radius:10px; padding:14px 14px 6px; }
.chart figcaption { font-weight:600; margin-bottom:6px; }
.plot { position:relative; } .plot svg { width:100%; height:auto; display:block; }
.grid { stroke:var(--grid); stroke-width:1; } .tick { fill:var(--text-secondary); font-size:11px; }
.line { stroke-width:2; stroke-linejoin:round; } .dot { stroke:var(--surface-1); stroke-width:2; }
.band0 { fill:var(--band-a); } .band1 { fill:var(--band-b); }
.marker { stroke:var(--critical); stroke-width:1.5; stroke-dasharray:4 3; } .marker-label { fill:var(--text-secondary); font-size:11px; }
.direct { fill:var(--text-primary); font-size:12px; font-weight:600; paint-order:stroke; stroke:var(--surface-1); stroke-width:3px; }
.crosshair { stroke:var(--text-secondary); stroke-width:1; }
.legend { display:flex; gap:16px; font-size:12px; color:var(--text-secondary); margin-bottom:4px; }
.legend i, .tooltip i { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:6px; vertical-align:-1px; }
.tooltip { position:absolute; top:8px; background:var(--surface-1); border:1px solid var(--border); border-radius:8px; padding:6px 10px; font-size:12px; pointer-events:none; box-shadow:0 2px 10px rgba(0,0,0,.12); white-space:nowrap; }
.tt-head { color:var(--text-secondary); margin-bottom:2px; }
.failure { margin-bottom:12px; } .failure img { max-width:180px; border:1px solid var(--border); border-radius:6px; margin:8px 8px 0 0; }
code, pre { font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace; } pre { white-space:pre-wrap; margin:6px 0 0; }
details summary { cursor:pointer; color:var(--text-secondary); margin:6px 0; }
dl.meta { display:grid; grid-template-columns:max-content 1fr; gap:4px 16px; margin:0; } dl.meta dt { color:var(--text-secondary); } dl.meta dd { margin:0; }
.theme { float:right; } .theme button { background:var(--surface-1); color:var(--text-primary); border:1px solid var(--border); border-radius:6px; padding:4px 10px; cursor:pointer; }
`;

const quadrantLabel: Record<ScreenStats['quadrant'], string> = {
  'heavy+busy': 'heavy · busy',
  'heavy+rare': 'heavy · rare',
  'light+busy': 'light · busy',
  'light+rare': 'light · rare',
  unscored: 'not scored',
};

function statusFor(pct: number | null): { cls: string; label: string } {
  if (pct === null) return { cls: '', label: '–' };
  if (pct < 5) return { cls: 's-good', label: 'Smooth' };
  if (pct < 10) return { cls: 's-warning', label: 'Some jank' };
  if (pct < 20) return { cls: 's-serious', label: 'Janky' };
  return { cls: 's-critical', label: 'Very janky' };
}

export function writeReport(dir: string, meta: RunMeta, r: Results, failures: FailureRecord[], steps: StepRecord[]): string {
  const link = (p: string | null) => (p ? relative(dir, p).split('\\').join('/') : null);
  const d = meta.device;
  const t = r.totals;
  const t0 = r.series.rss[0]?.[0] ?? Date.parse(meta.startedAt);
  const t1 = r.series.rss.at(-1)?.[0] ?? t0 + 60_000;
  const hz = runRefreshHz(meta);
  const budget = (1000 / (hz || 60)).toFixed(1);
  const leak = r.lifetimes.find((l) => l.leakSuspected);
  const judgedLife = [...r.lifetimes].reverse().find((l) => l.reason.startsWith('Steady'));
  const jankStatus = statusFor(t.frames.jankyPct);
  const problems = t.appProblems + t.crashes + t.anrs;

  const tiles = [
    { label: 'Steps completed', value: `${t.okSteps}/${t.steps}`, sub: `${Math.round(t.durationS / 60)} min measured` },
    { label: 'Janky frames', value: num(t.frames.jankyPct, 1, '%'), sub: `of ${t.frames.frames} frames`, status: jankStatus },
    { label: 'Slowest frames', value: `${t.frames.p99Ms ?? '–'} ms`, sub: `p99 · p90 ${t.frames.p90Ms ?? '–'} ms` },
    {
      label: 'Crashes · ANRs',
      value: `${t.crashes} · ${t.anrs}`,
      sub: `${t.restarts} restart${t.restarts === 1 ? '' : 's'}`,
      status: problems ? { cls: 's-critical', label: 'Problems found' } : { cls: 's-good', label: 'None' },
    },
    {
      label: 'Memory',
      value: leak ? 'Leak?' : judgedLife ? 'Steady' : '–',
      sub: leak
        ? `trend ${signed(leak.slopeMbPerMin, 1, ' MB/min')}`
        : judgedLife
          ? `trend ${signed(judgedLife.slopeMbPerMin, 1, ' MB/min')}`
          : 'run too short to judge',
      status: leak ? { cls: 's-serious', label: 'Check' } : undefined,
    },
    { label: 'Cold start', value: t.coldStartMedianMs !== null ? `${Math.round(t.coldStartMedianMs)} ms` : '–', sub: meta.coldStartMs.length ? `median of ${meta.coldStartMs.length}` : 'not measured' },
    { label: 'Peak skin temp', value: num(t.maxSkinC, 1, ' °C'), sub: `thermal status ${t.maxThermalStatus ?? '–'}` },
  ];

  const screenRows = r.screens
    .map((s) => {
      const st = statusFor(s.frames.jankyPct);
      const width = Math.min(100, (s.frames.jankyPct ?? 0) * 3);
      const why = [...s.heavyReasons, ...s.busyReasons].join('; ');
      return `<tr>
  <td><b>${esc(s.name)}</b><br><span class="tag" title="${esc(why)}">${quadrantLabel[s.quadrant]}</span></td>
  <td class="n">${s.visits}</td><td class="n">${Math.round(s.timeS)} s</td><td class="n">${s.frames.frames}</td>
  <td class="n"><span class="bar" style="width:${width.toFixed(0)}px"></span>${num(s.frames.jankyPct, 1, '%')}<br>${st.cls ? `<span class="status ${st.cls}" style="font-size:11px">${st.label}</span>` : ''}</td>
  <td class="n">${s.frames.p90Ms ?? '–'} / ${s.frames.p99Ms ?? '–'} ms</td>
  <td class="n">${s.frames.slowUiThread} / ${s.frames.slowBitmapUploads} / ${s.frames.slowDrawCommands}</td>
  <td class="n">${num(s.cpuAvgPct, 0, '%')}</td>
  <td class="n">${signed(s.memPerVisitMb, 1, ' MB')}</td>
  <td class="n">${s.failures || ''}</td>
</tr>`;
    })
    .join('');

  const lifeRows = r.lifetimes
    .map(
      (l) => `<tr><td>${l.pid}</td><td class="n">${num(l.minutes, 1, ' min')}</td><td class="n">${num(l.startMb, 0)} → ${num(l.endMb, 0)} MB (peak ${num(l.peakMb, 0)})</td>
  <td class="n">${signed(l.slopeMbPerMin, 2, ' MB/min')}</td><td class="n">${num(l.graphicsMb.start, 0)} → ${num(l.graphicsMb.end, 0)} MB</td>
  <td class="n">${l.views.start ?? '–'} → ${l.views.end ?? '–'}</td>
  <td>${l.leakSuspected ? '<span class="status s-serious">Possible leak</span><br>' : ''}${esc(l.reason)}</td></tr>`,
    )
    .join('');

  const markers = [
    ...r.series.restarts.map((tt) => ({ t: tt, label: 'restart' })),
    ...failures.filter((f) => f.kind === 'crash' || f.kind === 'anr').map((f) => ({ t: f.t, label: f.kind === 'crash' ? 'crash' : 'ANR' })),
  ];
  // Where each long-enough lifetime leaves warm-up: the leak check judges only what comes after.
  const warmMarkers = r.lifetimes
    .filter((l) => l.minutes >= LEAK.warmupMinutes + LEAK.minMinutes)
    .map((l) => ({ t: l.startT + LEAK.warmupMinutes * 60_000, label: 'warm-up ends' }));
  const memChart = chart({
    id: 'mem',
    title: 'App memory over time',
    unit: 'MB',
    t0,
    t1,
    bands: r.series.screenBands,
    markers: [...markers, ...warmMarkers],
    series: [
      { name: 'RSS', color: '--series-1', points: r.series.rss },
      { name: 'PSS', color: '--series-2', points: r.series.pss, dots: r.series.pss.length < 80 },
    ],
  });
  const jankChart = chart({
    id: 'jank',
    title: `Janky frames over time (frames over ${budget} ms, per sampling window)`,
    unit: '%',
    t0,
    t1,
    bands: r.series.screenBands,
    markers,
    zero: true,
    height: 200,
    series: [{ name: 'Janky frames', color: '--series-1', points: r.series.jankPct }],
  });
  const thermalChart = chart({
    id: 'thermal',
    title: 'Phone skin temperature',
    unit: '°C',
    t0,
    t1,
    height: 180,
    minSpan: 4,
    series: [{ name: 'Skin', color: '--series-1', points: r.series.thermal, dots: r.series.thermal.length < 80 }],
  });

  // Per-minute memory table (the table view for the memory chart).
  const perMinute = new Map<number, number[]>();
  for (const [tt, v] of r.series.rss) {
    const m = Math.floor((tt - t0) / 60_000);
    perMinute.set(m, [...(perMinute.get(m) ?? []), v]);
  }
  const memTable = [...perMinute.entries()]
    .map(([m, vs]) => `<tr><td class="n">${m}</td><td class="n">${Math.min(...vs).toFixed(0)}</td><td class="n">${(vs.reduce((a, b) => a + b, 0) / vs.length).toFixed(0)}</td><td class="n">${Math.max(...vs).toFixed(0)}</td></tr>`)
    .join('');

  const failureBlock = (title: string, list: FailureRecord[], cls: string, intro: string) =>
    list.length
      ? `<h3><span class="status ${cls}">${esc(title)} (${list.length})</span></h3><p class="muted">${esc(intro)}</p>` +
        list
          .map((f) => {
            const shots = [f.evidence.screenshot, f.evidence.maestroScreenshot].filter(Boolean).map((p) => `<a href="${esc(link(p))}"><img src="${esc(link(p))}" alt="screenshot"></a>`).join('');
            const files = [
              ['trace', f.evidence.trace],
              ['logcat', f.evidence.logcat],
              ['view hierarchy', f.evidence.hierarchy],
              ['evidence folder', f.evidence.dir],
            ]
              .filter(([, p]) => p)
              .map(([n, p]) => `<a href="${esc(link(p as string))}">${n}</a>`)
              .join(' · ');
            return `<div class="card failure"><b>#${f.n} ${esc(f.kind)}</b> at step ${f.stepIndex ?? '?'} · block <code>${esc(f.block ?? '–')}</code> · screen ${esc(f.screen ?? '–')}${f.quarantined ? ' · <span class="tag">set aside after 3 failures</span>' : ''}
  <pre>${esc(f.message)}</pre>${shots ? `<div>${shots}</div>` : ''}<div class="muted" style="margin-top:6px">${files}</div>
  <div style="margin-top:6px">Replay: <code>${esc(f.replay)}</code></div></div>`;
          })
          .join('')
      : '';

  const app = failures.filter((f) => f.category === 'app');
  const test = failures.filter((f) => f.category === 'test');
  const dev = failures.filter((f) => f.category === 'device');
  const unmatched = meta.events.filter((e) => !failures.some((f) => f.kind === e.type && Math.abs(f.t - e.t) < 120_000));

  const blockRows = r.blocks
    .sort((a, b) => b.failures - a.failures || b.runs - a.runs)
    .map((b) => `<tr><td><code>${esc(b.block)}</code>${b.quarantined ? ' <span class="tag">set aside</span>' : ''}</td><td class="n">${b.runs}</td><td class="n">${b.failures || ''}</td><td class="n">${num(b.avgS, 1, ' s')}</td></tr>`)
    .join('');

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>perfsoak · ${esc(meta.package)} · ${esc(meta.label)}</title><style>${CSS}</style></head>
<body><div class="viz-root"><main>
<div class="theme"><button onclick="const r=document.documentElement;r.dataset.theme=(r.dataset.theme==='dark'||(!r.dataset.theme&&matchMedia('(prefers-color-scheme: dark)').matches))?'light':'dark'">Light / dark</button></div>
<h1>${esc(meta.package)} · ${esc(meta.label)}</h1>
<div class="muted">Run ${esc(meta.id)} · ${esc(meta.status)}${meta.stopReason ? ` (${esc(meta.stopReason)})` : ''} · ${esc(d.manufacturer)} ${esc(d.model)} · Android ${esc(d.androidVersion)} · app ${esc(meta.app.versionName)} (${meta.app.debuggable ? 'debug build' : 'release build'}) · ${esc(meta.mode)} mode${meta.weak ? ' · weak-phone mode' : ''}</div>
${meta.app.debuggable ? '<p><span class="status s-warning">Debug build</span> Numbers from debug builds are much worse than release. Use a release build for real results.</p>' : ''}

<div class="tiles">${tiles
    .map((x) => `<div class="card tile"><div class="label">${esc(x.label)}</div><div class="value">${esc(x.value)}</div><div class="sub">${x.status ? `<span class="status ${x.status.cls}">${esc(x.status.label)}</span> ` : ''}${esc(x.sub)}</div></div>`)
    .join('')}</div>

<h2>Screens</h2>
<p class="muted">Heavy and busy screens first. Janky = frames over ${budget} ms (one frame at ${hz ?? 60} Hz${hz !== d.screen.refreshHz ? `, capped from ${d.screen.refreshHz} Hz by weak-phone mode` : ''}). Memory per visit is the median change in RSS across one visit; a screen that always adds memory is worth a closer look.</p>
<table><thead><tr><th>Screen</th><th class="n">Visits</th><th class="n">Time</th><th class="n">Frames</th><th class="n">Janky</th><th class="n">p90 / p99</th><th class="n" title="Slow UI thread / slow bitmap uploads / slow draw commands">Slow UI / bitmap / draw</th><th class="n">CPU</th><th class="n">Memory / visit</th><th class="n">Failures</th></tr></thead>
<tbody>${screenRows || '<tr><td colspan="10" class="muted">No screen data.</td></tr>'}</tbody></table>

<h2>Memory</h2>
${memChart}
<details><summary>Memory per minute (table)</summary><table><thead><tr><th class="n">Minute</th><th class="n">Min RSS (MB)</th><th class="n">Avg</th><th class="n">Max</th></tr></thead><tbody>${memTable}</tbody></table></details>
<h3>App lifetimes</h3>
<p class="muted">A new process means the app restarted (crash, kill or relaunch). Leak checks look at each lifetime on its own.</p>
<table><thead><tr><th>PID</th><th class="n">Length</th><th class="n">Memory</th><th class="n">Trend</th><th class="n">Graphics</th><th class="n">Views</th><th>Verdict</th></tr></thead><tbody>${lifeRows}</tbody></table>

<h2>Frames</h2>
${jankChart}

<h2>Problems</h2>
${!failures.length && !unmatched.length ? '<p><span class="status s-good">No problems</span> Every step completed without crashes, ANRs or failed steps.</p>' : ''}
${failureBlock('App problems', app, 's-critical', 'Real bugs: crashes, ANRs, or the app dying. Fix these in the app.')}
${unmatched.length ? `<h3><span class="status s-critical">Crashes/ANRs outside a failed step (${unmatched.length})</span></h3>${unmatched.map((e) => `<div class="card failure"><b>${esc(e.type)}</b> · ${esc(e.detail)}</div>`).join('')}` : ''}
${failureBlock('Test problems', test, 's-warning', 'The flow could not do a step, but the app was alive. Usually the flow needs updating (perf-flow can repair it).')}
${failureBlock('Device problems', dev, 's-serious', 'Phone or tooling issues: disconnects, Maestro errors.')}

<h2>Phone</h2>
${thermalChart}
<div class="card"><dl class="meta">
<dt>Phone</dt><dd>${esc(d.manufacturer)} ${esc(d.model)} (${esc(d.serial)})</dd>
<dt>Chip</dt><dd>${esc(d.soc)} · ${d.cpuCores ?? '?'} cores · max ${esc(d.cpuMaxMhz.join(' / '))} MHz · ${esc(d.abi)}</dd>
<dt>RAM</dt><dd>${d.ramTotalMb ? (d.ramTotalMb / 1024).toFixed(1) + ' GB' : '–'}</dd>
<dt>Android</dt><dd>${esc(d.androidVersion)} (API ${d.sdkInt ?? '–'}), patch ${esc(d.securityPatch)}</dd>
<dt>Screen</dt><dd>${esc(d.screen.size)} @ ${d.screen.densityDpi ?? '–'} dpi, ${d.screen.refreshHz ?? '–'} Hz</dd>
<dt>At start</dt><dd>battery ${d.state.batteryPercent ?? '–'}% at ${d.state.batteryTempC ?? '–'} °C, power saver ${d.state.powerSaver ? 'on' : 'off'}, animations ${esc(d.state.animationScales.window ?? '1')}</dd>
<dt>Battery</dt><dd>${t.battery.start ?? '–'}% → ${t.battery.end ?? '–'}%</dd>
</dl></div>

<h2>Blocks</h2>
<table><thead><tr><th>Block</th><th class="n">Runs</th><th class="n">Failures</th><th class="n">Avg time</th></tr></thead><tbody>${blockRows}</tbody></table>

<h2>Run settings</h2>
<div class="card"><dl class="meta">
<dt>Journey</dt><dd>${esc(meta.journey?.name ?? meta.label)} (${esc(meta.journey?.kind ?? 'fixed steps')})</dd>
<dt>Seed</dt><dd><code>${meta.seed}</code> · replay any point with <code>perfsoak replay --run ${esc(meta.id)} --until &lt;step&gt;</code></dd>
<dt>Start</dt><dd>${meta.clean ? 'clean (app data wiped, fresh login)' : 'kept the existing session'}</dd>
${Object.keys(t.sampleGaps ?? {}).length ? `<dt>Sampling gaps</dt><dd>${Object.entries(t.sampleGaps).map(([k, n]) => `${esc(k)} ${n}`).join(', ')} failed or timed-out readings (charts leave these blank)</dd>` : ''}
<dt>Batches</dt><dd>${meta.batches.length} Maestro calls, ${meta.recoveries.length} recoveries (${meta.recoveries.filter((x) => !x.ok).length} failed)</dd>
<dt>Steps</dt><dd>${steps.length} planned, ${t.okSteps} ok, ${t.failedSteps} failed, ${t.skippedSteps} not run (after a failure the rest of that batch is skipped)</dd>
<dt>Settings changed</dt><dd>${meta.settingsChanged.map((c) => `${esc(c.namespace)} ${esc(c.key)} = ${esc(c.value)} (was ${esc(c.previous ?? 'unset')}, restored)`).join('<br>') || 'none'}</dd>
${meta.weak ? `<dt>Memory pressure</dt><dd>${meta.trimMemoryAt.length} × RUNNING_CRITICAL trim signals</dd>` : ''}
<dt>Started</dt><dd>${esc(meta.startedAt)} → ${esc(meta.endedAt)}</dd>
</dl></div>
<p class="muted" style="margin-top:24px">Generated by perfsoak ${esc(meta.tool.version)} · per-screen frame numbers are accurate to the 2 s sampling window.</p>
</main></div><script>${HOVER_SCRIPT}</script></body></html>`;

  const file = join(dir, 'report.html');
  writeFileSync(file, html);
  return file;
}
