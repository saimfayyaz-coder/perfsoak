import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { connectDevice, findAdb, type Adb } from '../lib/adb.ts';
import { sleep } from '../lib/exec.ts';
import { fmt, heading, info, percentile, printJson, warn } from '../lib/out.ts';
import { projectDataDir } from '../lib/paths.ts';
import { readGfxinfo, resetGfxinfo, type GfxStats } from '../collectors/gfxinfo.ts';
import { readMeminfo, type MemInfo } from '../collectors/meminfo.ts';
import { cpuPercent, readProcSample, type ProcSample } from '../collectors/proc.ts';
import { readThermal, type ThermalState } from '../collectors/thermal.ts';
import { readAppInfo, readDeviceProfile } from '../device/profile.ts';

/**
 * Phase 0 check: samples one app for a while (optionally scrolling it with adb swipes)
 * to prove the numbers are trustworthy and to measure how long each collector takes.
 */
export interface ProbeOptions {
  pkg: string;
  serial?: string;
  durationS: number;
  intervalMs: number;
  /** 0 turns full meminfo off, to compare jank with and without it. */
  meminfoEveryS: number;
  thermalEveryS: number;
  scroll: boolean;
  out?: string;
  json: boolean;
}

interface Sample {
  tS: number;
  pid: number | null;
  rssKb: number | null;
  threads: number | null;
  cpuPct: number | null;
  procMs: number;
}

interface TimedMem {
  tS: number;
  ms: number;
  mem: MemInfo | null;
}

interface TimedThermal {
  tS: number;
  ms: number;
  thermal: ThermalState;
}

interface ProbeEvent {
  tS: number;
  type: 'pid-changed' | 'app-not-running' | 'sample-failed';
  detail: string;
}

async function waitForPid(adb: Adb, pkg: string, timeoutMs: number): Promise<number | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const pid = await adb.pidOf(pkg);
    if (pid) return pid;
    await sleep(500);
  }
  return null;
}

/** Scrolls the screen with adb swipes until stopped: mostly down the list, sometimes back up. */
function startScrolling(adb: Adb, screenSize: string | null): () => Promise<void> {
  const [w, h] = (screenSize ?? '1080x2400').split('x').map(Number) as [number, number];
  const x = Math.round(w / 2);
  const low = Math.round(h * 0.75);
  const high = Math.round(h * 0.3);
  let running = true;
  const loop = (async () => {
    let n = 0;
    while (running) {
      n++;
      const up = n % 6 === 0;
      await adb.shell(`input swipe ${x} ${up ? high : low} ${x} ${up ? low : high} 250`);
      await sleep(900);
    }
  })();
  return async () => {
    running = false;
    await loop;
  };
}

export async function probe(opts: ProbeOptions): Promise<number> {
  const adbBin = await findAdb();
  if (!adbBin) throw new Error('adb not found. Run `perfsoak doctor`.');
  const adb = await connectDevice(adbBin, opts.serial);

  const app = await readAppInfo(adb, opts.pkg);
  if (!app.installed) throw new Error(`${opts.pkg} is not installed on ${adb.serial}.`);
  const device = await readDeviceProfile(adb);

  const screen = await adb.screenState();
  if (!screen.awake || screen.locked) {
    throw new Error(
      `The phone's screen is ${!screen.awake ? 'off' : 'locked'}. Unlock it and keep it awake ` +
        '(Developer options → Stay awake while charging), then run again.',
    );
  }

  // Always bring the app to the front, so swipes can never land on another app.
  const wasRunning = (await adb.pidOf(opts.pkg)) !== null;
  await adb.launch(opts.pkg);
  let pid = await waitForPid(adb, opts.pkg, 15_000);
  if (!pid) throw new Error(`${opts.pkg} did not start.`);
  await sleep(wasRunning ? 1_000 : 3_000); // let the screen settle

  if (!opts.json) {
    heading(`Probing ${opts.pkg} on ${device.model ?? adb.serial} for ${opts.durationS}s${opts.scroll ? ' (auto-scrolling)' : ''}`);
    if (app.debuggable) warn('This is a debuggable build: numbers will be worse than release. Use a release build for real results.');
  }

  await resetGfxinfo(adb, opts.pkg);
  const stopScrolling = opts.scroll ? startScrolling(adb, device.screen.size) : null;

  const samples: Sample[] = [];
  const mems: TimedMem[] = [];
  const thermals: TimedThermal[] = [];
  const events: ProbeEvent[] = [];
  const start = performance.now();
  const elapsedS = () => (performance.now() - start) / 1000;
  let prev: ProcSample | null = null;
  let nextMem = 0;
  let nextThermal = 0;

  while (elapsedS() < opts.durationS) {
    const tickStart = performance.now();
    const tS = elapsedS();

    const currentPid = await adb.pidOf(opts.pkg);
    if (currentPid !== pid) {
      events.push({
        tS,
        type: currentPid ? 'pid-changed' : 'app-not-running',
        detail: currentPid ? `${pid} → ${currentPid} (app restarted: crash or kill)` : `process ${pid} is gone`,
      });
      pid = currentPid;
      prev = null;
    }

    if (pid) {
      const t0 = performance.now();
      const s = await readProcSample(adb, pid);
      const procMs = performance.now() - t0;
      if (!s) events.push({ tS, type: 'sample-failed', detail: `could not read /proc/${pid}` });
      samples.push({
        tS,
        pid,
        rssKb: s?.rssKb ?? null,
        threads: s?.threads ?? null,
        cpuPct: s && prev ? cpuPercent(prev, s) : null,
        procMs,
      });
      prev = s;

      if (opts.meminfoEveryS > 0 && tS >= nextMem) {
        const t1 = performance.now();
        const mem = await readMeminfo(adb, opts.pkg);
        mems.push({ tS, ms: performance.now() - t1, mem });
        nextMem = tS + opts.meminfoEveryS;
      }
    }

    if (tS >= nextThermal) {
      const t2 = performance.now();
      const thermal = await readThermal(adb);
      thermals.push({ tS, ms: performance.now() - t2, thermal });
      nextThermal = tS + opts.thermalEveryS;
    }

    const spent = performance.now() - tickStart;
    if (spent < opts.intervalMs) await sleep(opts.intervalMs - spent);
  }

  await stopScrolling?.();
  const gfx: GfxStats | null = await readGfxinfo(adb, opts.pkg);

  const rss = samples.map((s) => s.rssKb).filter((v): v is number => v !== null);
  const cpu = samples.map((s) => s.cpuPct).filter((v): v is number => v !== null);
  const firstMem = mems.find((m) => m.mem)?.mem ?? null;
  const lastMem = [...mems].reverse().find((m) => m.mem)?.mem ?? null;
  const summary = {
    samples: samples.length,
    effectiveIntervalMs: samples.length > 1 ? ((samples.at(-1)!.tS - samples[0]!.tS) / (samples.length - 1)) * 1000 : null,
    rssKb: { start: rss[0] ?? null, end: rss.at(-1) ?? null, max: rss.length ? Math.max(...rss) : null },
    cpuPct: { avg: cpu.length ? cpu.reduce((a, b) => a + b, 0) / cpu.length : null, p95: percentile(cpu, 95) },
    meminfo: { start: firstMem, end: lastMem },
    collectorCostMs: {
      procP50: percentile(samples.map((s) => s.procMs), 50),
      procP95: percentile(samples.map((s) => s.procMs), 95),
      meminfoP50: percentile(mems.map((m) => m.ms), 50),
      meminfoP95: percentile(mems.map((m) => m.ms), 95),
      thermalP50: percentile(thermals.map((t) => t.ms), 50),
    },
    thermal: { start: thermals[0]?.thermal ?? null, end: thermals.at(-1)?.thermal ?? null },
    frames: gfx,
    events,
  };

  const result = {
    tool: 'perfsoak probe',
    at: new Date().toISOString(),
    options: { ...opts, json: undefined },
    device,
    app,
    summary,
    samples,
    meminfo: mems,
    thermal: thermals,
  };

  const outDir = resolve(opts.out ?? join(projectDataDir(process.cwd()), 'probe'));
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `${result.at.replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(result, null, 2));

  if (opts.json) {
    printJson({ file, summary });
    return 0;
  }

  heading('Memory');
  info(`RSS (every ${opts.intervalMs} ms): start ${fmt.mb(summary.rssKb.start)}, end ${fmt.mb(summary.rssKb.end)}, max ${fmt.mb(summary.rssKb.max)}`);
  if (firstMem && lastMem) {
    info(`PSS total: ${fmt.mb(firstMem.totalPssKb)} → ${fmt.mb(lastMem.totalPssKb)}`);
    info(`  Java ${fmt.mb(firstMem.javaHeapKb)} → ${fmt.mb(lastMem.javaHeapKb)}, Native ${fmt.mb(firstMem.nativeHeapKb)} → ${fmt.mb(lastMem.nativeHeapKb)}, Graphics ${fmt.mb(firstMem.graphicsKb)} → ${fmt.mb(lastMem.graphicsKb)}`);
    info(`  Views ${firstMem.views ?? '–'} → ${lastMem.views ?? '–'}, Activities ${firstMem.activities ?? '–'} → ${lastMem.activities ?? '–'}`);
  }
  heading('CPU');
  info(`avg ${fmt.pct(summary.cpuPct.avg)}, p95 ${fmt.pct(summary.cpuPct.p95)} (of one core)`);
  heading('Frames (gfxinfo)');
  if (gfx) {
    info(`${gfx.totalFrames} frames, janky ${gfx.jankyFrames} (${gfx.jankyPercent}%)`);
    info(`p50 ${gfx.p50Ms ?? '–'} ms, p90 ${gfx.p90Ms ?? '–'} ms, p99 ${gfx.p99Ms ?? '–'} ms`);
    info(`slow UI thread ${gfx.slowUiThread ?? '–'}, slow bitmap uploads ${gfx.slowBitmapUploads ?? '–'}, slow draw ${gfx.slowDrawCommands ?? '–'}, deadline missed ${gfx.frameDeadlineMissed ?? '–'}`);
  } else warn('No frame stats (the app may not draw with Android\'s renderer, e.g. Flutter).');
  heading('Thermal');
  const t0 = summary.thermal.start;
  const t1 = summary.thermal.end;
  info(`status ${t0?.status ?? '–'} → ${t1?.status ?? '–'}, skin ${t0?.skinC ?? '–'} → ${t1?.skinC ?? '–'} °C, battery ${t0?.batteryC ?? '–'} → ${t1?.batteryC ?? '–'} °C`);
  heading('Collector cost (adb round trip)');
  const c = summary.collectorCostMs;
  info(`/proc sample p50 ${c.procP50 !== null ? fmt.ms(c.procP50) : '–'}, p95 ${c.procP95 !== null ? fmt.ms(c.procP95) : '–'}`);
  info(`meminfo p50 ${c.meminfoP50 !== null ? fmt.ms(c.meminfoP50) : '–'}, p95 ${c.meminfoP95 !== null ? fmt.ms(c.meminfoP95) : '–'}`);
  info(`thermal p50 ${c.thermalP50 !== null ? fmt.ms(c.thermalP50) : '–'}`);
  if (events.length) {
    heading('Events');
    for (const e of events) warn(`${e.tS.toFixed(1)}s ${e.type}: ${e.detail}`);
  }
  console.log(`\nSaved: ${file}`);
  return 0;
}
