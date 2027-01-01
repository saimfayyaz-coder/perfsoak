import type { Adb } from '../lib/adb.ts';

export interface BatteryState {
  level: number | null;
  tempC: number | null;
  charging: boolean | null;
}

export function parseBattery(out: string): BatteryState {
  const level = out.match(/^\s*level:\s*(\d+)/m)?.[1];
  const temp = out.match(/^\s*temperature:\s*(\d+)/m)?.[1];
  const powered = [...out.matchAll(/^\s*(?:AC|USB|Wireless|Dock) powered:\s*(true|false)/gm)].map((m) => m[1]);
  return {
    level: level !== undefined ? Number(level) : null,
    tempC: temp !== undefined ? Number(temp) / 10 : null,
    charging: powered.length ? powered.includes('true') : null,
  };
}

export async function readBattery(adb: Adb): Promise<BatteryState> {
  return parseBattery((await adb.shell('dumpsys battery')).stdout);
}
