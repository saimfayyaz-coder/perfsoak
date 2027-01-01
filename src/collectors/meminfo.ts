import type { Adb } from '../lib/adb.ts';

/** App memory breakdown from `dumpsys meminfo <pkg>` (App Summary + Objects), in KB. */
export interface MemInfo {
  javaHeapKb: number | null;
  nativeHeapKb: number | null;
  codeKb: number | null;
  stackKb: number | null;
  graphicsKb: number | null;
  privateOtherKb: number | null;
  systemKb: number | null;
  totalPssKb: number | null;
  totalRssKb: number | null;
  /** Live Android View objects: keeps growing when views leak. */
  views: number | null;
  /** Live Activity objects: more than expected means a leaked screen (native apps). */
  activities: number | null;
}

export function parseMeminfo(out: string): MemInfo | null {
  const summaryAt = out.indexOf('App Summary');
  if (summaryAt === -1) return null;
  const summary = out.slice(summaryAt);
  const row = (label: string) => {
    const m = summary.match(new RegExp(`^\\s*${label}:\\s+(\\d+)`, 'm'));
    return m?.[1] !== undefined ? Number(m[1]) : null;
  };
  const totalPss =
    summary.match(/TOTAL PSS:\s+(\d+)/)?.[1] ?? summary.match(/^\s*TOTAL:\s+(\d+)/m)?.[1];
  const totalRss = summary.match(/TOTAL RSS:\s+(\d+)/)?.[1];
  const obj = (label: string) => {
    const m = out.match(new RegExp(`\\b${label}:\\s+(\\d+)`));
    return m?.[1] !== undefined ? Number(m[1]) : null;
  };
  return {
    javaHeapKb: row('Java Heap'),
    nativeHeapKb: row('Native Heap'),
    codeKb: row('Code'),
    stackKb: row('Stack'),
    graphicsKb: row('Graphics'),
    privateOtherKb: row('Private Other'),
    systemKb: row('System'),
    totalPssKb: totalPss !== undefined ? Number(totalPss) : null,
    totalRssKb: totalRss !== undefined ? Number(totalRss) : null,
    views: obj('Views'),
    activities: obj('Activities'),
  };
}

export async function readMeminfo(adb: Adb, pkg: string, timeoutMs = 30_000): Promise<MemInfo | null> {
  return parseMeminfo(await adb.text(`dumpsys meminfo ${pkg}`, timeoutMs));
}
