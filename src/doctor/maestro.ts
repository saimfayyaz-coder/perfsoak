import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../lib/exec.ts';
import { isWindows, toolsDir } from '../lib/paths.ts';

/**
 * The Maestro release perfsoak is tested with. Pinned so flows behave the same on every machine;
 * bumped only in a perfsoak release after checking compatibility.
 */
export const MAESTRO_PIN = {
  version: '2.14.0',
  url: 'https://github.com/mobile-dev-inc/Maestro/releases/download/cli-2.14.0/maestro.zip',
  sha256: '8ec4d45b57d8fe1cabac5063fba93fe8badd1b0768a01918be2c192b28b96500',
  sizeBytes: 349_755_070,
};

export const pinnedMaestroDir = () => join(toolsDir(), 'maestro', MAESTRO_PIN.version);

export interface MaestroInstall {
  source: 'PATH' | 'perfsoak tools';
  /** Command or full path used to start Maestro. */
  bin: string;
  version: string | null;
}

const maestroBin = (dir: string) => join(dir, 'bin', isWindows ? 'maestro.bat' : 'maestro');

/** Maestro copies downloaded by perfsoak: ~/.perfsoak/tools/maestro/<version>/maestro/bin/maestro */
function perfsoakMaestros(): { version: string; bin: string }[] {
  const dir = join(toolsDir(), 'maestro');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((version) => ({ version, bin: maestroBin(join(dir, version, 'maestro')) }))
    .filter((m) => existsSync(m.bin));
}

async function version(bin: string, env?: NodeJS.ProcessEnv): Promise<string | null | undefined> {
  // maestro.bat needs a shell on Windows. Returns undefined when Maestro does not start at all.
  const r = await run(bin, ['--version'], { timeoutMs: 60_000, shell: isWindows, env });
  if (r.code !== 0) return undefined;
  return r.stdout.trim().split(/\r?\n/).pop()?.trim() || null;
}

export async function findMaestro(javaHome: string | null): Promise<MaestroInstall | null> {
  const env = javaHome ? { ...process.env, JAVA_HOME: javaHome } : undefined;
  for (const m of perfsoakMaestros()) {
    const v = await version(m.bin, env);
    if (v !== undefined) return { source: 'perfsoak tools', bin: m.bin, version: v ?? m.version };
  }
  const v = await version('maestro', env);
  return v === undefined ? null : { source: 'PATH', bin: 'maestro', version: v };
}
