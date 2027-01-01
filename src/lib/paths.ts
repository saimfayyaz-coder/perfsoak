import { homedir, platform } from 'node:os';
import { join } from 'node:path';

export const isWindows = platform() === 'win32';
export const isMac = platform() === 'darwin';

/** Per-user folder for tools perfsoak downloads itself (Maestro, portable Java). */
export const toolsDir = () => join(homedir(), '.perfsoak', 'tools');

/** Per-project folder: config, flows, journeys and run results. */
export const projectDataDir = (projectRoot: string) => join(projectRoot, '.perfsoak');

export const exe = (name: string) => (isWindows ? `${name}.exe` : name);

/** Default Android SDK locations per OS, used when adb is not on PATH. */
export function defaultSdkDirs(): string[] {
  const dirs = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(
    (d): d is string => !!d,
  );
  if (isWindows && process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, 'Android', 'Sdk'));
  else if (isMac) dirs.push(join(homedir(), 'Library', 'Android', 'sdk'));
  else dirs.push(join(homedir(), 'Android', 'Sdk'));
  return dirs;
}
