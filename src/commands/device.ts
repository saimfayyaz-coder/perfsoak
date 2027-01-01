import { connectDevice, findAdb } from '../lib/adb.ts';
import { heading, info, printJson } from '../lib/out.ts';
import { readAppInfo, readDeviceProfile } from '../device/profile.ts';

export async function device(opts: { serial?: string; pkg?: string; json: boolean }): Promise<number> {
  const adbBin = await findAdb();
  if (!adbBin) throw new Error('adb not found. Run `perfsoak doctor`.');
  const adb = await connectDevice(adbBin, opts.serial);
  const profile = await readDeviceProfile(adb);
  const app = opts.pkg ? await readAppInfo(adb, opts.pkg) : null;

  if (opts.json) {
    printJson({ device: profile, app });
    return 0;
  }
  const p = profile;
  heading(`${p.manufacturer ?? ''} ${p.model ?? ''} (${p.serial})`.trim());
  info(`Chip:     ${p.soc ?? '–'}  ·  ${p.cpuCores ?? '?'} cores  ·  max ${p.cpuMaxMhz.join(' / ') || '?'} MHz  ·  ${p.abi ?? ''}`);
  info(`RAM:      ${p.ramTotalMb !== null ? `${(p.ramTotalMb / 1024).toFixed(1)} GB` : '–'}`);
  info(`Android:  ${p.androidVersion ?? '–'} (API ${p.sdkInt ?? '–'}), patch ${p.securityPatch ?? '–'}`);
  info(`Screen:   ${p.screen.size ?? '–'} @ ${p.screen.densityDpi ?? '–'} dpi, ${p.screen.refreshHz ?? '–'} Hz`);
  info(
    `State:    battery ${p.state.batteryPercent ?? '–'}% at ${p.state.batteryTempC ?? '–'}°C, power saver ${p.state.powerSaver === null ? '–' : p.state.powerSaver ? 'ON' : 'off'}, ` +
      `animations ${p.state.animationScales.window ?? '1'}/${p.state.animationScales.transition ?? '1'}/${p.state.animationScales.animator ?? '1'}`,
  );
  if (app) {
    heading(`App ${app.package}`);
    if (!app.installed) info('Not installed on this device.');
    else info(`Version ${app.versionName ?? '–'} (${app.versionCode ?? '–'}), ${app.debuggable ? 'DEBUGGABLE build' : 'release (not debuggable)'}`);
  }
  return 0;
}
