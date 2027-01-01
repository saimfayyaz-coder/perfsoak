import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { heading, info, ok, printJson, warn } from '../lib/out.ts';
import { newSeed, type Step } from '../journey/engine.ts';
import { readConfig, readJourney, readScreens, store, writeScreens, type ScreenMap, type Store } from '../project/store.ts';
import { analyze, type Results } from '../report/analyze.ts';
import { writeReport } from '../report/html.ts';
import { runSoak, type FailureRecord, type RunMeta, type RunOutput, type StepRecord } from '../run/runner.ts';
import type { SampleData } from '../run/sampler.ts';

export interface RunCommandOptions {
  project?: string;
  serial?: string;
  journey?: string;
  durationMin: number;
  seed?: number;
  keepSession: boolean;
  weak: boolean;
  coldStarts: number;
  json: boolean;
}

const mapOrNull = (s: Store): ScreenMap | null => (existsSync(s.screens) ? readScreens(s) : null);

/** Analyses a finished run, writes results.json and report.html, prints a short summary. */
function finish(out: RunOutput, map: ScreenMap | null, json: boolean): Results {
  const results = analyze(out.meta, out.steps, out.failures, out.samples, map);
  writeFileSync(join(out.dir, 'results.json'), JSON.stringify(results, null, 2));
  const report = writeReport(out.dir, out.meta, results, out.failures, out.steps);
  if (json) {
    printJson({ dir: out.dir, report, status: out.meta.status, stopReason: out.meta.stopReason, totals: results.totals });
    return results;
  }
  const t = results.totals;
  heading(`Run ${out.meta.id}: ${out.meta.status}${out.meta.stopReason ? ` (${out.meta.stopReason})` : ''}`);
  info(`${t.okSteps}/${t.steps} steps ok in ${Math.round(t.durationS / 60)} min · frames ${t.frames.frames}, janky ${t.frames.jankyPct?.toFixed(1) ?? '–'}%, p99 ${t.frames.p99Ms ?? '–'} ms`);
  info(`crashes ${t.crashes}, ANRs ${t.anrs}, app problems ${t.appProblems}, test problems ${t.testProblems}, device problems ${t.deviceProblems}`);
  for (const l of results.lifetimes) if (l.leakSuspected) warn(`Possible leak in process ${l.pid}: ${l.reason}`);
  ok(`Report: ${report}`);
  return results;
}

function saveMapSnapshot(dir: string, map: ScreenMap | null): void {
  if (map) writeFileSync(join(dir, 'screens.json'), JSON.stringify(map, null, 2));
}

export async function runCommand(o: RunCommandOptions): Promise<number> {
  const s = store(o.project);
  const config = readConfig(s);
  if (!o.journey) throw new Error('run needs --journey <name> (a file in .perfsoak/journeys/).');
  const journey = readJourney(s, o.journey);
  const map = mapOrNull(s);
  const out = await runSoak({
    store: s,
    config,
    map,
    journey,
    fixedSteps: null,
    seed: o.seed ?? newSeed(),
    durationS: o.durationMin * 60,
    clean: !o.keepSession && !config.auth.manualLogin,
    weak: o.weak,
    coldStarts: o.coldStarts,
    serial: o.serial,
    label: journey.name + (o.weak ? '-weak' : ''),
    log: o.json ? () => undefined : (m) => console.log(m),
  });
  saveMapSnapshot(out.dir, map);
  finish(out, map, o.json);
  return out.meta.status === 'error' ? 1 : 0;
}

// ---------- verify and tour: generated step lists over screens.json ----------

/** Shortest list of exit blocks from home to a screen. */
function pathTo(map: ScreenMap, target: string): string[] | null {
  const queue: { id: string; path: string[] }[] = [{ id: map.home, path: [] }];
  const seen = new Set([map.home]);
  while (queue.length) {
    const { id, path } = queue.shift()!;
    if (id === target) return path;
    for (const e of map.screens.find((s) => s.id === id)?.exits ?? []) {
      if (seen.has(e.to)) continue;
      seen.add(e.to);
      queue.push({ id: e.to, path: [...path, e.block] });
    }
  }
  return null;
}

/** Screen a block starts on: its own metadata, or the screen that lists it as an action or exit. */
function startScreen(map: ScreenMap, block: string): string | null {
  if (map.blocks[block]?.screen) return map.blocks[block]!.screen!;
  const s = map.screens.find((sc) => sc.actions?.some((a) => a.block === block) || sc.exits?.some((e) => e.block === block));
  return s?.id ?? null;
}

const blockStep = (block: string, screen: string | null, params: Record<string, string> = {}): Step => ({ kind: 'block', block, params, screen });

function minParams(params: Record<string, string | number | [number, number]> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(params ?? {}).map(([k, v]) => [k, String(Array.isArray(v) ? v[0] : v)]));
}

export async function verifyCommand(o: { project?: string; serial?: string; blocks: string[]; json: boolean }): Promise<number> {
  const s = store(o.project);
  const config = readConfig(s);
  const map = readScreens(s);
  const home = config.home?.block;
  if (!home) throw new Error('config.home.block is not set: verify needs a way back to the home screen.');
  const requested = o.blocks.length ? o.blocks : Object.keys(map.blocks);
  // Blocks that change data (post, like, send) only run when the config allows it.
  const changesData = requested.filter((b) => map.blocks[b]?.changesData && !config.allowDataChanges);
  const names = requested.filter((b) => !changesData.includes(b));
  const steps: Step[] = [];
  const unreachable: string[] = [];
  const landsOn = (from: string, block: string) => map.screens.find((sc) => sc.id === from)?.exits?.find((e) => e.block === block)?.to ?? from;
  let last: string = map.home;
  for (const block of names) {
    const screen = startScreen(map, block);
    const path = screen ? pathTo(map, screen) : null;
    if (block !== home && (screen === null || path === null)) {
      unreachable.push(block);
      continue;
    }
    steps.push(blockStep(home, last));
    let current = map.home;
    for (const p of path ?? []) {
      steps.push(blockStep(p, current));
      current = landsOn(current, p);
    }
    const action = map.screens.find((sc) => sc.id === current)?.actions?.find((a) => a.block === block);
    steps.push(blockStep(block, current, minParams(action?.params)));
    last = block === home ? map.home : landsOn(current, block);
  }
  steps.push(blockStep(home, last));

  const out = await runSoak({
    store: s,
    config,
    map,
    journey: null,
    fixedSteps: steps,
    seed: 0,
    durationS: 0,
    clean: false,
    weak: false,
    coldStarts: 0,
    serial: o.serial,
    label: 'verify',
    log: o.json ? () => undefined : (m) => console.log(m),
  });
  saveMapSnapshot(out.dir, map);

  // A block passes when every run of it as the target step passed.
  const results: Record<string, 'pass' | 'fail' | 'not-run' | 'unreachable' | 'skipped (changes data)'> = {};
  for (const block of names) {
    if (unreachable.includes(block)) {
      results[block] = 'unreachable';
      continue;
    }
    const runs = out.steps.filter((r) => r.step.kind === 'block' && r.step.block === block && r.status !== 'skipped');
    results[block] = !runs.length ? 'not-run' : runs.every((r) => r.status === 'ok') ? 'pass' : 'fail';
  }
  const today = new Date().toISOString().slice(0, 10);
  for (const [block, r] of Object.entries(results)) {
    map.blocks[block] ??= {};
    map.blocks[block]!.verified = r === 'pass' ? today : null;
  }
  writeScreens(s, map);
  for (const b of changesData) results[b] = 'skipped (changes data)';

  if (o.json) {
    printJson({ dir: out.dir, results, failures: out.failures.map((f) => ({ block: f.block, category: f.category, message: f.message, evidence: f.evidence })) });
  } else {
    heading('Verify');
    for (const [block, r] of Object.entries(results)) (r === 'pass' ? ok : warn)(`${block}: ${r}`);
    for (const f of out.failures) info(`${f.block ?? '?'}: ${f.message.slice(0, 160)}  (evidence: ${f.evidence.dir})`);
  }
  return Object.values(results).every((r) => r === 'pass' || r === 'skipped (changes data)') ? 0 : 1;
}

export async function tourCommand(o: { project?: string; serial?: string; seconds: number; json: boolean }): Promise<number> {
  const s = store(o.project);
  const config = readConfig(s);
  const map = readScreens(s);
  const home = config.home?.block;
  if (!home) throw new Error('config.home.block is not set.');
  const steps: Step[] = [];
  // Going home is time spent on the screen being left; setup already ends on the home screen.
  let last: string = map.home;
  for (const screen of map.screens) {
    const path = pathTo(map, screen.id);
    if (path === null) continue;
    steps.push(blockStep(home, last));
    let current = map.home;
    for (const p of path) {
      steps.push(blockStep(p, current));
      current = map.screens.find((sc) => sc.id === current)?.exits?.find((e) => e.block === p)?.to ?? current;
    }
    const action = screen.actions?.find((a) => !map.blocks[a.block]?.changesData);
    if (action) steps.push(blockStep(action.block, screen.id, minParams(action.params)));
    steps.push({ kind: 'dwell', seconds: o.seconds, screen: screen.id });
    last = screen.id;
  }
  steps.push(blockStep(home, last));
  const out = await runSoak({
    store: s,
    config,
    map,
    journey: null,
    fixedSteps: steps,
    seed: 0,
    durationS: 0,
    clean: false,
    weak: false,
    coldStarts: 0,
    serial: o.serial,
    label: 'tour',
    log: o.json ? () => undefined : (m) => console.log(m),
  });
  saveMapSnapshot(out.dir, map);
  finish(out, map, o.json);
  return 0;
}

// ---------- replay ----------

function runDir(s: Store, id: string): string {
  const dir = existsSync(id) ? resolve(id) : join(s.runs, id);
  if (!existsSync(join(dir, 'run.json'))) throw new Error(`No run found at ${dir}`);
  return dir;
}

export async function replayCommand(o: { project?: string; serial?: string; run: string; until?: number; json: boolean }): Promise<number> {
  const s = store(o.project);
  const config = readConfig(s);
  const dir = runDir(s, o.run);
  const meta = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as RunMeta;
  const recorded = JSON.parse(readFileSync(join(dir, 'steps.json'), 'utf8')) as StepRecord[];
  const until = o.until ?? recorded.length - 1;
  const steps = recorded.filter((r) => r.index <= until).map((r) => r.step);
  if (meta.package !== config.package) warn(`Run was on ${meta.package}; config now targets ${config.package}.`);
  const map = existsSync(join(dir, 'screens.json')) ? (JSON.parse(readFileSync(join(dir, 'screens.json'), 'utf8')) as ScreenMap) : mapOrNull(s);
  const out = await runSoak({
    store: s,
    config,
    map,
    journey: null,
    fixedSteps: steps,
    seed: meta.seed,
    durationS: 0,
    clean: meta.clean,
    weak: meta.weak,
    coldStarts: 0,
    serial: o.serial,
    label: `replay-${meta.id.slice(0, 15)}`,
    log: o.json ? () => undefined : (m) => console.log(m),
  });
  saveMapSnapshot(out.dir, map);
  finish(out, map, o.json);
  if (!o.json) info(`Replayed steps 0–${until} of ${meta.id}. The app is left where step ${until} ended.`);
  return 0;
}

// ---------- report (re-render from saved files) ----------

export function loadRun(s: Store, id: string): { dir: string; meta: RunMeta; steps: StepRecord[]; failures: FailureRecord[]; samples: SampleData; map: ScreenMap | null } {
  const dir = runDir(s, id);
  const meta = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as RunMeta;
  const steps = JSON.parse(readFileSync(join(dir, 'steps.json'), 'utf8')) as StepRecord[];
  const failures = existsSync(join(dir, 'failures.json')) ? (JSON.parse(readFileSync(join(dir, 'failures.json'), 'utf8')) as FailureRecord[]) : [];
  const samples: SampleData = { proc: [], gfx: [], mem: [], thermal: [], battery: [], lifetimes: [], gaps: [] };
  const ends = new Map<number, number>();
  const file = join(dir, 'samples.ndjson');
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const { kind, ...p } = JSON.parse(line) as { kind: string } & Record<string, unknown>;
      if (kind === 'lifetime') samples.lifetimes.push(p as never);
      else if (kind === 'lifetimeEnd') ends.set(p.pid as number, p.endT as number);
      else if (kind === 'gap') samples.gaps.push(p as never);
      else if (kind in samples) (samples[kind as keyof SampleData] as unknown[]).push(p);
    }
    // Close lifetimes: where the sampler saw the process go, else where the next starts, else at the final sample.
    samples.lifetimes.forEach(
      (l, i) => (l.endT = ends.get(l.pid) ?? samples.lifetimes[i + 1]?.startT ?? samples.proc.at(-1)?.t ?? l.startT),
    );
  }
  const map = existsSync(join(dir, 'screens.json')) ? (JSON.parse(readFileSync(join(dir, 'screens.json'), 'utf8')) as ScreenMap) : null;
  return { dir, meta, steps, failures, samples, map };
}

export function reportCommand(o: { project?: string; run?: string; json: boolean }): number {
  const s = store(o.project);
  const id = o.run ?? latestRunId(s);
  const r = loadRun(s, id);
  finish({ dir: r.dir, meta: r.meta, steps: r.steps, failures: r.failures, samples: r.samples }, r.map, o.json);
  return 0;
}

/** Newest run folder (run ids start with a sortable timestamp). */
export function latestRunId(s: Store): string {
  const runs = existsSync(s.runs) ? readdirSync(s.runs).filter((d) => existsSync(join(s.runs, d, 'run.json'))).sort() : [];
  if (!runs.length) throw new Error(`No runs in ${s.runs}`);
  return runs.at(-1)!;
}
