import type { Adb } from '../lib/adb.ts';

/** Everything about the phone and app that affects results. Stored with every run. */
export interface DeviceProfile {
  serial: string;
  manufacturer: string | null;
  model: string | null;
  device: string | null;
  soc: string | null;
  abi: string | null;
  cpuCores: number | null;
  cpuMaxMhz: number[];
  ramTotalMb: number | null;
  androidVersion: string | null;
  sdkInt: number | null;
  securityPatch: string | null;
  screen: { size: string | null; densityDpi: number | null; refreshHz: number | null };
  state: {
    batteryPercent: number | null;
    batteryTempC: number | null;
    powerSaver: boolean | null;
    animationScales: { window: string | null; transition: string | null; animator: string | null };
  };
}

export interface AppInfo {
  package: string;
  versionName: string | null;
  versionCode: number | null;
  debuggable: boolean;
  installed: boolean;
}

const SECTIONS = ['props', 'mem', 'cpufreq', 'possible', 'wmsize', 'wmdensity', 'battery', 'lowpower', 'anim', 'display'] as const;
type Section = (typeof SECTIONS)[number];

const SCRIPT = [
  'echo @@props; getprop',
  'echo @@mem; cat /proc/meminfo',
  'echo @@cpufreq; cat /sys/devices/system/cpu/cpu*/cpufreq/cpuinfo_max_freq 2>/dev/null',
  'echo @@possible; cat /sys/devices/system/cpu/possible',
  'echo @@wmsize; wm size',
  'echo @@wmdensity; wm density',
  'echo @@battery; dumpsys battery',
  'echo @@lowpower; settings get global low_power',
  'echo @@anim; settings get global window_animation_scale; settings get global transition_animation_scale; settings get global animator_duration_scale',
  'echo @@display; dumpsys display | grep -E "mActiveSfDisplayMode|mActiveDisplayMode|renderFrameRate|fps=" | head -5',
].join('; ');

function splitSections(out: string): Record<Section, string> {
  const result = {} as Record<Section, string>;
  for (const part of out.split(/^@@/m)) {
    const nl = part.indexOf('\n');
    const name = part.slice(0, nl).trim() as Section;
    if (SECTIONS.includes(name)) result[name] = part.slice(nl + 1);
  }
  return result;
}

const prop = (props: string, key: string): string | null => {
  const m = props.match(new RegExp(`^\\[${key.replace(/\./g, '\\.')}\\]: \\[(.*)\\]`, 'm'));
  return m?.[1] ? m[1] : null;
};

const numOrNull = (v: string | null | undefined): number | null => {
  if (v === null || v === undefined || v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Parses "0-7" or "0-3,4-7" into a core count. */
function coreCount(possible: string | undefined): number | null {
  if (!possible?.trim()) return null;
  let count = 0;
  for (const range of possible.trim().split(',')) {
    const [a, b] = range.split('-').map(Number);
    if (a === undefined || !Number.isFinite(a)) return null;
    count += b !== undefined && Number.isFinite(b) ? b - a + 1 : 1;
  }
  return count;
}

export function parseDeviceProfile(serial: string, out: string): DeviceProfile {
  const s = splitSections(out);
  const props = s.props ?? '';
  const memTotalKb = numOrNull(s.mem?.match(/MemTotal:\s+(\d+)/)?.[1]);
  const freqsKhz = (s.cpufreq ?? '').split(/\s+/).map(Number).filter((n) => n > 0);
  const size = s.wmsize?.match(/Override size:\s*(\S+)/)?.[1] ?? s.wmsize?.match(/Physical size:\s*(\S+)/)?.[1] ?? null;
  const density =
    s.wmdensity?.match(/Override density:\s*(\d+)/)?.[1] ?? s.wmdensity?.match(/Physical density:\s*(\d+)/)?.[1];
  const refresh =
    s.display?.match(/renderFrameRate\s*[=:]?\s*([\d.]+)/)?.[1] ?? s.display?.match(/fps=([\d.]+)/)?.[1];
  const batteryLevel = s.battery?.match(/^\s*level:\s*(\d+)/m)?.[1];
  const batteryTemp = s.battery?.match(/^\s*temperature:\s*(\d+)/m)?.[1];
  const lowPower = s.lowpower?.trim();
  const [win, trans, anim] = (s.anim ?? '').split(/\r?\n/).map((l) => l.trim());
  const scale = (v: string | undefined) => (v && v !== 'null' ? v : null);

  return {
    serial,
    manufacturer: prop(props, 'ro.product.manufacturer'),
    model: prop(props, 'ro.product.model'),
    device: prop(props, 'ro.product.device'),
    soc:
      [prop(props, 'ro.soc.manufacturer'), prop(props, 'ro.soc.model')].filter(Boolean).join(' ') ||
      prop(props, 'ro.board.platform') ||
      prop(props, 'ro.hardware'),
    abi: prop(props, 'ro.product.cpu.abi'),
    cpuCores: coreCount(s.possible),
    // Unique max speeds per cluster, e.g. [1803, 2253, 2802] on a Pixel 6.
    cpuMaxMhz: [...new Set(freqsKhz.map((k) => Math.round(k / 1000)))].sort((a, b) => a - b),
    ramTotalMb: memTotalKb !== null ? Math.round(memTotalKb / 1024) : null,
    androidVersion: prop(props, 'ro.build.version.release'),
    sdkInt: numOrNull(prop(props, 'ro.build.version.sdk')),
    securityPatch: prop(props, 'ro.build.version.security_patch'),
    screen: { size, densityDpi: numOrNull(density), refreshHz: numOrNull(refresh) },
    state: {
      batteryPercent: numOrNull(batteryLevel),
      // dumpsys battery reports tenths of a degree.
      batteryTempC: batteryTemp !== undefined ? Number(batteryTemp) / 10 : null,
      powerSaver: lowPower === '1' ? true : lowPower === '0' ? false : null,
      animationScales: { window: scale(win), transition: scale(trans), animator: scale(anim) },
    },
  };
}

export async function readDeviceProfile(adb: Adb): Promise<DeviceProfile> {
  return parseDeviceProfile(adb.serial, await adb.text(SCRIPT, 30_000));
}

export function parseAppInfo(pkg: string, out: string): AppInfo {
  const installed = out.includes(`Package [${pkg}]`);
  const versionName = out.match(/versionName=(\S+)/)?.[1] ?? null;
  const versionCode = out.match(/versionCode=(\d+)/)?.[1];
  const flags = out.match(/pkgFlags=\[([^\]]*)\]/)?.[1] ?? '';
  return {
    package: pkg,
    versionName,
    versionCode: versionCode !== undefined ? Number(versionCode) : null,
    debuggable: /\bDEBUGGABLE\b/.test(flags),
    installed,
  };
}

export async function readAppInfo(adb: Adb, pkg: string): Promise<AppInfo> {
  return parseAppInfo(pkg, (await adb.shell(`dumpsys package ${pkg}`)).stdout);
}
