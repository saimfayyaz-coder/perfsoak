import type { Adb } from '../lib/adb.ts';

/**
 * Phone temperature and throttling state from `dumpsys thermalservice`.
 * Status: 0 none, 1 light, 2 moderate, 3 severe, 4 critical, 5 emergency, 6 shutdown.
 */
export interface ThermalState {
  status: number | null;
  skinC: number | null;
  batteryC: number | null;
  cpuMaxC: number | null;
}

// Android's Temperature types: 0 CPU, 1 GPU, 2 BATTERY, 3 SKIN.
const TYPE_CPU = 0;
const TYPE_BATTERY = 2;
const TYPE_SKIN = 3;

export function parseThermal(out: string): ThermalState {
  const status = out.match(/Thermal Status:\s*(\d+)/)?.[1];
  // Only the "Current temperatures from HAL" block holds live values.
  const start = out.indexOf('Current temperatures from HAL');
  const block = start === -1 ? out : out.slice(start, out.indexOf('\n\n', start) === -1 ? undefined : out.indexOf('\n\n', start));
  let skinC: number | null = null;
  let batteryC: number | null = null;
  let cpuMaxC: number | null = null;
  for (const m of block.matchAll(/mValue=([\d.-]+),\s*mType=(\d+),\s*mName=([^,]+)/g)) {
    const value = Math.round(Number(m[1]) * 10) / 10;
    const type = Number(m[2]);
    if (!Number.isFinite(value)) continue;
    if (type === TYPE_SKIN && skinC === null) skinC = value;
    else if (type === TYPE_BATTERY && batteryC === null) batteryC = value;
    else if (type === TYPE_CPU) cpuMaxC = cpuMaxC === null ? value : Math.max(cpuMaxC, value);
  }
  return { status: status !== undefined ? Number(status) : null, skinC, batteryC, cpuMaxC };
}

export async function readThermal(adb: Adb): Promise<ThermalState> {
  return parseThermal(await adb.text('dumpsys thermalservice'));
}
