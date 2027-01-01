import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Adb } from '../lib/adb.ts';
import { run, runToFile } from '../lib/exec.ts';

/** Device clock minus host clock, in ms. logcat uses the device clock; everything else uses the host's. */
export async function clockOffsetMs(adb: Adb): Promise<number> {
  const before = Date.now();
  const out = (await adb.shell('date +%s.%N')).stdout.trim();
  const after = Date.now();
  const device = Number(out) * 1000;
  return Number.isFinite(device) ? Math.round(device - (before + after) / 2) : 0;
}

export interface AppEvent {
  /** Host epoch ms. */
  t: number;
  type: 'crash' | 'anr';
  pid: number | null;
  detail: string;
}

/**
 * Crashes and ANRs of the package since a host time, from the events log buffer
 * (am_crash / am_anr lines carry the package name).
 */
export async function appEventsSince(adb: Adb, pkg: string, sinceHostMs: number, offsetMs: number): Promise<AppEvent[]> {
  const sinceDevice = (sinceHostMs + offsetMs) / 1000;
  const out = (await adb.shell('logcat -b events -d -v epoch', 30_000)).stdout;
  const events: AppEvent[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^\s*([\d.]+)\s+\d+\s+\d+\s+\w\s+(am_crash|am_anr)\s*:\s*\[(.*)\]\s*$/);
    if (!m || Number(m[1]) < sinceDevice) continue;
    const fields = m[3]!.split(',');
    if (!fields.includes(pkg)) continue;
    events.push({
      t: Math.round(Number(m[1]) * 1000 - offsetMs),
      type: m[2] === 'am_crash' ? 'crash' : 'anr',
      pid: Number(fields[1]) || null,
      detail: m[2] === 'am_crash' ? crashDetail(fields) : fields.slice(4).join(',').trim(),
    });
  }
  return events;
}

/**
 * am_crash fields: user, pid, process, flags, exception class, message, file, line, recoverable.
 * The message may contain commas, so the fixed fields are read from both ends.
 */
export function crashDetail(fields: string[]): string {
  if (fields.length < 9) return fields.slice(3).join(',').trim();
  const cls = fields[4]!.trim().split('.').at(-1)!;
  const msg = fields.slice(5, -3).join(',').trim();
  const file = fields.at(-3)!.trim();
  const line = fields.at(-2)!.trim();
  return `${cls}${msg ? `: ${msg}` : ''}${file ? ` (${file}:${line})` : ''}`;
}

/** Stack trace of a crash from the crash log buffer, or an ANR report from dropbox. */
export async function traceFor(adb: Adb, pkg: string, event: AppEvent, offsetMs: number): Promise<string> {
  if (event.type === 'crash') {
    const since = (event.t + offsetMs) / 1000 - 5;
    const out = (await adb.shell('logcat -b crash -d -v epoch', 30_000)).stdout;
    const lines = out.split(/\r?\n/).filter((l) => {
      const ts = Number(l.trim().split(/\s+/)[0]);
      return Number.isFinite(ts) && ts >= since && (event.pid === null || l.includes(` ${event.pid} `));
    });
    return lines.slice(0, 300).join('\n');
  }
  return pickAnrEntry((await adb.shell('dumpsys dropbox --print data_app_anr', 60_000)).stdout, pkg, event.pid);
}

/** The dropbox ANR report for this process (newest first match), without the dropbox header. */
export function pickAnrEntry(out: string, pkg: string, pid: number | null): string {
  const entries = out
    .replace(/\r/g, '')
    .split(/\n={10,}\n/)
    .slice(1)
    .filter((e) => e.includes(`Process: ${pkg}`));
  const mine = pid !== null ? entries.filter((e) => e.includes(`PID: ${pid}\n`)) : [];
  return ((mine.length ? mine : entries).at(-1) ?? '').split('\n').slice(0, 400).join('\n');
}

/** Screenshot, view hierarchy and logcat tail, saved for one failure. */
export async function captureEvidence(adb: Adb, dir: string): Promise<{ screenshot: string | null; hierarchy: string | null; logcat: string }> {
  mkdirSync(dir, { recursive: true });
  const shot = join(dir, 'screenshot.png');
  const okShot = await runToFile(adb.bin, ['-s', adb.serial, 'exec-out', 'screencap', '-p'], shot);
  const hierarchy = join(dir, 'hierarchy.xml');
  const dump = await adb.shell('uiautomator dump /sdcard/perfsoak-dump.xml >/dev/null 2>&1; cat /sdcard/perfsoak-dump.xml', 30_000);
  const hasDump = dump.stdout.includes('<hierarchy');
  if (hasDump) writeFileSync(hierarchy, dump.stdout.slice(dump.stdout.indexOf('<?xml') >= 0 ? dump.stdout.indexOf('<?xml') : 0));
  const logcat = join(dir, 'logcat.txt');
  writeFileSync(logcat, (await adb.shell('logcat -d -t 500 -v epoch', 30_000)).stdout);
  return { screenshot: okShot ? shot : null, hierarchy: hasDump ? hierarchy : null, logcat };
}

/** The app's launcher activity, e.g. com.example/.MainActivity. */
export async function launcherActivity(adb: Adb, pkg: string): Promise<string | null> {
  const out = (await adb.shell(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${pkg}`)).stdout;
  const line = out.trim().split(/\r?\n/).pop()?.trim();
  return line && line.includes('/') ? line : null;
}

/** Cold start: stop the app, start it, read TotalTime from `am start -W`. */
export async function coldStartMs(adb: Adb, pkg: string, activity: string): Promise<number | null> {
  await adb.shell(`am force-stop ${pkg}`);
  const out = (await adb.shell(`am start -W -n ${activity}`, 60_000)).stdout;
  const total = out.match(/TotalTime:\s*(\d+)/)?.[1];
  return total !== undefined ? Number(total) : null;
}

/** Whether adb can still reach the device. */
export async function deviceOnline(adb: Adb): Promise<boolean> {
  const r = await run(adb.bin, ['-s', adb.serial, 'get-state'], { timeoutMs: 10_000 });
  return r.code === 0 && r.stdout.trim() === 'device';
}

// ---------- settings changed for a run and restored afterwards ----------

export interface SettingChange {
  namespace: 'global' | 'system' | 'secure';
  key: string;
  value: string;
  /** Value before the run; null means it was unset. */
  previous: string | null;
}

export async function changeSetting(adb: Adb, namespace: SettingChange['namespace'], key: string, value: string): Promise<SettingChange> {
  const before = (await adb.shell(`settings get ${namespace} ${key}`)).stdout.trim();
  await adb.shell(`settings put ${namespace} ${key} ${value}`);
  return { namespace, key, value, previous: before === 'null' || before === '' ? null : before };
}

export async function restoreSettings(adb: Adb, changes: SettingChange[]): Promise<void> {
  for (const c of [...changes].reverse()) {
    await adb.shell(c.previous === null ? `settings delete ${c.namespace} ${c.key}` : `settings put ${c.namespace} ${c.key} ${c.previous}`);
  }
}
