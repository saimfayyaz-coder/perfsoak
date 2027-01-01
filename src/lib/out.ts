/** Small output helpers: plain text for people, --json for Claude and scripts. */
export const ok = (msg: string) => console.log(`  ✓ ${msg}`);
export const warn = (msg: string) => console.log(`  ! ${msg}`);
export const fail = (msg: string) => console.log(`  ✗ ${msg}`);
export const info = (msg: string) => console.log(`    ${msg}`);
export const heading = (msg: string) => console.log(`\n${msg}`);
export const printJson = (value: unknown) => console.log(JSON.stringify(value, null, 2));

export const fmt = {
  mb: (kb: number | null) => (kb === null ? '–' : `${(kb / 1024).toFixed(1)} MB`),
  ms: (ms: number) => `${Math.round(ms)} ms`,
  pct: (p: number | null) => (p === null ? '–' : `${p.toFixed(1)}%`),
};

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}
