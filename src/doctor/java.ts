import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run } from '../lib/exec.ts';
import { exe, isMac, isWindows, toolsDir } from '../lib/paths.ts';

export const MIN_JAVA_MAJOR = 17;

export interface JavaCandidate {
  /** Where it was found: JAVA_HOME, PATH, Android Studio, perfsoak tools. */
  source: string;
  /** The java executable. */
  bin: string;
  /** JAVA_HOME to pass to Maestro; null when only found on PATH. */
  home: string | null;
  major: number | null;
  version: string | null;
}

/** Parses `java -version` output (printed on stderr), e.g. `openjdk version "17.0.20.1"`. */
export function parseJavaVersion(out: string): { version: string; major: number } | null {
  const m = out.match(/version "([^"]+)"/);
  if (!m?.[1]) return null;
  const parts = m[1].split(/[._-]/).map(Number);
  // Java 8 and older report "1.8.0_xxx".
  const major = parts[0] === 1 ? parts[1] : parts[0];
  return major !== undefined && Number.isFinite(major) ? { version: m[1], major } : null;
}

/** Android Studio ships its own Java (the "jbr" folder): most Android developers already have it. */
function androidStudioHomes(): string[] {
  if (isWindows) {
    const homes = ['C:\\Program Files\\Android\\Android Studio\\jbr'];
    if (process.env.LOCALAPPDATA) homes.push(join(process.env.LOCALAPPDATA, 'Programs', 'Android Studio', 'jbr'));
    return homes;
  }
  if (isMac) return ['/Applications/Android Studio.app/Contents/jbr/Contents/Home'];
  return ['/opt/android-studio/jbr', join(homedir(), 'android-studio', 'jbr')];
}

function perfsoakJavaHomes(): string[] {
  const dir = join(toolsDir(), 'java');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((d) => (isMac ? join(dir, d, 'Contents', 'Home') : join(dir, d)));
}

async function probe(source: string, bin: string, home: string | null): Promise<JavaCandidate | null> {
  if (bin !== 'java' && !existsSync(bin)) return null;
  const r = await run(bin, ['-version'], { timeoutMs: 15_000 });
  if (r.code !== 0) return null;
  const v = parseJavaVersion(r.stderr || r.stdout);
  return { source, bin, home, major: v?.major ?? null, version: v?.version ?? null };
}

/** Every Java found, in the order perfsoak prefers them. */
export async function findJavas(): Promise<JavaCandidate[]> {
  const found: JavaCandidate[] = [];
  const add = (c: JavaCandidate | null) => {
    if (c && !found.some((f) => f.bin === c.bin)) found.push(c);
  };
  const javaHome = process.env.JAVA_HOME;
  if (javaHome) add(await probe('JAVA_HOME', join(javaHome, 'bin', exe('java')), javaHome));
  add(await probe('PATH', 'java', null));
  for (const home of androidStudioHomes()) add(await probe('Android Studio', join(home, 'bin', exe('java')), home));
  for (const home of perfsoakJavaHomes()) add(await probe('perfsoak tools', join(home, 'bin', exe('java')), home));
  return found;
}

export const usableJava = (javas: JavaCandidate[]) =>
  javas.find((j) => j.major !== null && j.major >= MIN_JAVA_MAJOR) ?? null;

/** System-wide install command for this OS, shown only if the user prefers that over a portable Java. */
export function systemJavaInstallHint(): string {
  if (isWindows) return 'winget install Microsoft.OpenJDK.17';
  if (isMac) return 'brew install openjdk@17';
  return 'sudo apt install openjdk-17-jdk   (Fedora: sudo dnf install java-17-openjdk)';
}
