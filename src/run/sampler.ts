import { appendFileSync } from 'node:fs';
import type { Adb } from '../lib/adb.ts';
import { sleep } from '../lib/exec.ts';
import { readBattery, type BatteryState } from '../collectors/battery.ts';
import { readGfxSnapshot, type GfxStats } from '../collectors/gfxinfo.ts';
import { readMeminfo, type MemInfo } from '../collectors/meminfo.ts';
import { cpuPercent, readProcByPackage, type ProcSample } from '../collectors/proc.ts';
import { readThermal, type ThermalState } from '../collectors/thermal.ts';
import type { PerfsoakConfig } from '../project/store.ts';

// Every point carries t = host epoch ms, the same clock as Maestro's commands.json.
export interface ProcPoint { t: number; pid: number; rssKb: number | null; threads: number | null; cpuPct: number | null }
export interface GfxPoint { t: number; pid: number; stats: GfxStats; hist: Record<number, number> }
export interface MemPoint { t: number; pid: number; mem: MemInfo }
export interface ThermalPoint extends ThermalState { t: number }
export interface BatteryPoint extends BatteryState { t: number }
/** A reading that failed or timed out: the report shows it as missing data instead of drawing across it. */
export interface GapPoint { t: number; signal: 'proc' | 'gfx' | 'mem'; ms: number; error: string }
/** One app process lifetime. A new pid means the app was restarted (crash, kill, or relaunch). */
export interface Lifetime { pid: number; startT: number; endT: number | null }

export interface SampleData {
  proc: ProcPoint[];
  gfx: GfxPoint[];
  mem: MemPoint[];
  thermal: ThermalPoint[];
  battery: BatteryPoint[];
  lifetimes: Lifetime[];
  gaps: GapPoint[];
}

/**
 * Samples the app in the background while Maestro drives it. Each signal has its own loop,
 * so a slow reading never delays the others. Points are appended to an ndjson file as they come.
 */
export class Sampler {
  readonly data: SampleData = { proc: [], gfx: [], mem: [], thermal: [], battery: [], lifetimes: [], gaps: [] };
  private running = false;
  private loops: Promise<void>[] = [];
  private prevProc: ProcSample | null = null;
  private pid: number | null = null;
  private readonly adb: Adb;
  private readonly pkg: string;
  private readonly sampling: PerfsoakConfig['sampling'];
  private readonly file: string;

  constructor(adb: Adb, pkg: string, sampling: PerfsoakConfig['sampling'], file: string) {
    this.adb = adb;
    this.pkg = pkg;
    this.sampling = sampling;
    this.file = file;
  }

  get currentPid(): number | null {
    return this.pid;
  }

  start(): void {
    this.running = true;
    this.loops = [
      this.loop(this.sampling.procMs, () => this.sampleProc()),
      this.loop(this.sampling.gfxS * 1000, () => this.sampleGfx()),
      this.loop(this.sampling.meminfoS * 1000, () => this.sampleMem()),
      this.loop(this.sampling.thermalS * 1000, () => this.sampleDevice()),
    ];
  }

  async stop(): Promise<void> {
    this.running = false;
    await Promise.all(this.loops);
    const open = this.data.lifetimes.at(-1);
    if (open && open.endT === null) open.endT = Date.now();
  }

  /** Takes one of each sample right now (used at block boundaries we care about, e.g. run end). */
  async snapshot(): Promise<void> {
    await Promise.all([this.sampleProc(), this.sampleGfx(), this.sampleMem()]);
  }

  private async loop(everyMs: number, fn: () => Promise<void>): Promise<void> {
    if (everyMs <= 0) return;
    while (this.running) {
      const start = Date.now();
      try {
        await fn();
      } catch {
        // A failed reading is just a gap; the runner checks the device separately.
      }
      // Sleep in short slices so stop() returns quickly.
      let wait = everyMs - (Date.now() - start);
      while (this.running && wait > 0) {
        const slice = Math.min(wait, 250);
        await sleep(slice);
        wait -= slice;
      }
    }
  }

  private write(kind: string, point: object): void {
    appendFileSync(this.file, JSON.stringify({ kind, ...point }) + '\n');
  }

  private trackPid(pid: number | null, t: number): void {
    if (pid === this.pid) return;
    const open = this.data.lifetimes.at(-1);
    if (open && open.endT === null) {
      open.endT = t;
      this.write('lifetimeEnd', { pid: open.pid, endT: t });
    }
    if (pid) {
      const life = { pid, startT: t, endT: null };
      this.data.lifetimes.push(life);
      this.write('lifetime', life);
    }
    this.pid = pid;
    this.prevProc = null;
  }

  private gap(signal: GapPoint['signal'], t: number, error: string): void {
    const g: GapPoint = { t, signal, ms: Date.now() - t, error };
    this.data.gaps.push(g);
    this.write('gap', g);
  }

  /** Per-app reads get a timeout well under their interval, so one stuck call cannot hide a minute of data. */
  private timeout(everyMs: number): number {
    return Math.max(5_000, Math.min(15_000, everyMs * 2));
  }

  private async sampleProc(): Promise<void> {
    const t = Date.now();
    const { pid, sample, error } = await readProcByPackage(this.adb, this.pkg, this.timeout(this.sampling.procMs));
    if (error) return this.gap('proc', t, error);
    this.trackPid(pid, t);
    if (!pid || !sample) return;
    const point: ProcPoint = {
      t,
      pid,
      rssKb: sample.rssKb,
      threads: sample.threads,
      cpuPct: this.prevProc ? cpuPercent(this.prevProc, sample) : null,
    };
    this.prevProc = sample;
    this.data.proc.push(point);
    this.write('proc', point);
  }

  private async sampleGfx(): Promise<void> {
    const pid = this.pid;
    if (!pid) return;
    const t = Date.now();
    const { stats, hist } = await readGfxSnapshot(this.adb, this.pkg, this.timeout(this.sampling.gfxS * 1000));
    if (!stats || !hist) return this.pid === pid ? this.gap('gfx', t, 'no gfxinfo for the app') : undefined;
    const point: GfxPoint = { t, pid, stats, hist };
    this.data.gfx.push(point);
    this.write('gfx', point);
  }

  private async sampleMem(): Promise<void> {
    const pid = this.pid;
    if (!pid) return;
    const t = Date.now();
    const mem = await readMeminfo(this.adb, this.pkg, this.timeout(this.sampling.meminfoS * 1000));
    if (!mem) return this.pid === pid ? this.gap('mem', t, 'no meminfo for the app') : undefined;
    const point: MemPoint = { t, pid, mem };
    this.data.mem.push(point);
    this.write('mem', point);
  }

  private async sampleDevice(): Promise<void> {
    const t = Date.now();
    const [thermal, battery] = await Promise.all([readThermal(this.adb), readBattery(this.adb)]);
    const tp = { t, ...thermal };
    const bp = { t, ...battery };
    this.data.thermal.push(tp);
    this.data.battery.push(bp);
    this.write('thermal', tp);
    this.write('battery', bp);
  }
}
