import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { connectDevice, findAdb } from '../lib/adb.ts';
import { run } from '../lib/exec.ts';
import { heading, info, ok, warn } from '../lib/out.ts';
import { readConfig, store } from '../project/store.ts';

/** Runs the project's own build command from config.json (e.g. `npm run build:android:stage`). */
export async function buildApp(o: { project?: string }): Promise<number> {
  const s = store(o.project);
  const config = readConfig(s);
  if (!config.build?.command) throw new Error('No build command in config.json. Run `perfsoak init --build-command "..."`.');
  const cwd = resolve(s.root, config.build.cwd || '.');
  heading(`Building: ${config.build.command}`);
  info(`in ${cwd}`);
  const code = await new Promise<number | null>((done) => {
    const child = spawn(config.build!.command, { cwd, shell: true, stdio: 'inherit' });
    child.on('close', done);
    child.on('error', () => done(1));
  });
  if (code !== 0) throw new Error(`Build failed (exit ${code}).`);
  const apk = config.build.apk ? resolve(s.root, config.build.apk) : null;
  if (apk && !existsSync(apk)) warn(`Build finished but the APK is not at ${apk}. Check build.apk in config.json.`);
  else ok(`Built${apk ? `: ${apk}` : ''}`);
  return 0;
}

/**
 * Installs the configured APK. A different signing key (e.g. release over debug) makes Android refuse
 * the update: then it only uninstalls with --allow-uninstall, because that deletes the app's data on the phone.
 */
export async function installApp(o: { project?: string; serial?: string; apk?: string; allowUninstall: boolean }): Promise<number> {
  const s = store(o.project);
  const config = readConfig(s);
  const apk = o.apk ? resolve(o.apk) : config.build?.apk ? resolve(s.root, config.build.apk) : null;
  if (!apk || !existsSync(apk)) throw new Error(`APK not found: ${apk ?? '(none configured)'}`);
  const adbBin = await findAdb();
  if (!adbBin) throw new Error('adb not found.');
  const adb = await connectDevice(adbBin, o.serial);

  heading(`Installing ${apk}`);
  let r = await run(adb.bin, ['-s', adb.serial, 'install', '-r', apk], { timeoutMs: 300_000 });
  const out = r.stdout + r.stderr;
  if (r.code !== 0 && /INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i.test(out)) {
    if (!o.allowUninstall) {
      throw new Error(
        `The installed ${config.package} is signed with a different key (often a debug build). ` +
          'Installing needs an uninstall first, which deletes the app data on the phone. Re-run with --allow-uninstall if that is OK.',
      );
    }
    warn(`Uninstalling ${config.package} (different signing key).`);
    await run(adb.bin, ['-s', adb.serial, 'uninstall', config.package], { timeoutMs: 120_000 });
    r = await run(adb.bin, ['-s', adb.serial, 'install', apk], { timeoutMs: 300_000 });
  }
  if (r.code !== 0) throw new Error(`Install failed: ${(r.stdout + r.stderr).trim().split(/\r?\n/).pop()}`);
  ok(`Installed on ${adb.serial}`);
  return 0;
}
