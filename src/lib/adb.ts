import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { run, type RunResult } from './exec.ts';
import { defaultSdkDirs, exe } from './paths.ts';

export interface DeviceEntry {
  serial: string;
  /** device | unauthorized | offline | ... */
  state: string;
  model?: string;
  product?: string;
  device?: string;
}

/** Parses `adb devices -l`. */
export function parseDevices(out: string): DeviceEntry[] {
  const entries: DeviceEntry[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const [serial, state, ...rest] = line.trim().split(/\s+/);
    if (!serial || !state) continue;
    const entry: DeviceEntry = { serial, state };
    for (const kv of rest) {
      const [k, v] = kv.split(':');
      if (k === 'model' || k === 'product' || k === 'device') entry[k] = v;
    }
    entries.push(entry);
  }
  return entries;
}

/** Finds a working adb: PATH first, then the usual SDK folders. Returns null if none works. */
export async function findAdb(): Promise<string | null> {
  const candidates = ['adb', ...defaultSdkDirs().map((d) => join(d, 'platform-tools', exe('adb')))];
  for (const c of candidates) {
    if (c !== 'adb' && !existsSync(c)) continue;
    const r = await run(c, ['version'], { timeoutMs: 10_000 });
    if (r.code === 0) return c;
  }
  return null;
}

export class Adb {
  readonly bin: string;
  readonly serial: string;

  constructor(bin: string, serial: string) {
    this.bin = bin;
    this.serial = serial;
  }

  /** Runs one shell command on the device. Never throws. */
  shell(command: string, timeoutMs = 20_000): Promise<RunResult> {
    return run(this.bin, ['-s', this.serial, 'shell', command], { timeoutMs });
  }

  /** Like shell(), but throws on failure and returns stdout. */
  async text(command: string, timeoutMs = 20_000): Promise<string> {
    const r = await this.shell(command, timeoutMs);
    if (r.code !== 0) {
      throw new Error(`adb shell "${command}" failed: ${r.error ?? r.stderr.trim() ?? `exit ${r.code}`}`);
    }
    return r.stdout;
  }

  /** PID of the app's main process, or null when it is not running. */
  async pidOf(pkg: string): Promise<number | null> {
    const r = await this.shell(`pidof ${pkg}`);
    const pid = Number(r.stdout.trim().split(/\s+/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }

  /** Whether the screen is on and unlocked. Tests on a sleeping or locked phone measure nothing. */
  async screenState(): Promise<{ awake: boolean; locked: boolean }> {
    const power = (await this.shell('dumpsys power | grep mWakefulness=')).stdout;
    const win = (await this.shell('dumpsys window | grep -E "isKeyguardShowing=|mShowingLockscreen="')).stdout;
    return {
      awake: /mWakefulness=Awake/.test(power),
      locked: /isKeyguardShowing=true|mShowingLockscreen=true/.test(win),
    };
  }

  /** Launches the app's launcher activity. */
  launch(pkg: string): Promise<RunResult> {
    return this.shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  }
}

/** Picks the device to use: the given serial, or the only connected one. */
export async function connectDevice(adbBin: string, serial?: string): Promise<Adb> {
  const r = await run(adbBin, ['devices', '-l'], { timeoutMs: 10_000 });
  const ready = parseDevices(r.stdout).filter((d) => d.state === 'device');
  if (serial) {
    if (!ready.some((d) => d.serial === serial)) throw new Error(`Device ${serial} is not connected and ready.`);
    return new Adb(adbBin, serial);
  }
  if (ready.length === 0) throw new Error('No device connected. Plug in a phone with USB debugging on and accept the prompt.');
  if (ready.length > 1) {
    throw new Error(`Several devices connected (${ready.map((d) => d.serial).join(', ')}). Pick one with --serial.`);
  }
  return new Adb(adbBin, ready[0]!.serial);
}
