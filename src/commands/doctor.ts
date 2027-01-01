import { findAdb, parseDevices } from '../lib/adb.ts';
import { run } from '../lib/exec.ts';
import { fail, heading, info, ok, printJson, warn } from '../lib/out.ts';
import { toolsDir } from '../lib/paths.ts';
import { findJavas, MIN_JAVA_MAJOR, systemJavaInstallHint, usableJava } from '../doctor/java.ts';
import { findMaestro } from '../doctor/maestro.ts';

const MIN_NODE_MAJOR = 22;

/** Checks everything perfsoak needs. Installs nothing: it only reports and suggests. */
export async function doctor(json: boolean): Promise<number> {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const adb = await findAdb();
  const devices = adb ? parseDevices((await run(adb, ['devices', '-l'], { timeoutMs: 10_000 })).stdout) : [];
  const javas = await findJavas();
  const java = usableJava(javas);
  const maestro = await findMaestro(java?.home ?? null);

  const result = {
    node: { version: process.versions.node, ok: nodeMajor >= MIN_NODE_MAJOR },
    adb: { bin: adb, ok: !!adb },
    devices,
    java: { selected: java, found: javas, ok: !!java, minMajor: MIN_JAVA_MAJOR },
    maestro: { install: maestro, ok: !!maestro, toolsDir: toolsDir() },
  };
  const ready = result.node.ok && result.adb.ok && result.java.ok && result.maestro.ok && devices.some((d) => d.state === 'device');

  if (json) {
    printJson({ ...result, ready });
    return ready ? 0 : 1;
  }

  heading('perfsoak doctor');
  result.node.ok ? ok(`Node ${process.versions.node}`) : fail(`Node ${process.versions.node}: needs ${MIN_NODE_MAJOR}+`);

  if (adb) ok(`adb: ${adb}`);
  else {
    fail('adb not found');
    info('Install Android SDK platform-tools (comes with Android Studio) or add it to PATH.');
  }

  const readyDevices = devices.filter((d) => d.state === 'device');
  if (readyDevices.length) for (const d of readyDevices) ok(`Device: ${d.model ?? d.serial} (${d.serial})`);
  else fail('No device ready');
  for (const d of devices.filter((d) => d.state !== 'device')) {
    warn(`Device ${d.serial} is "${d.state}"${d.state === 'unauthorized' ? ': accept the USB debugging prompt on the phone' : ''}`);
  }

  if (java) ok(`Java ${java.version} (${java.source}${java.home ? `: ${java.home}` : ''})`);
  else {
    fail(`Java ${MIN_JAVA_MAJOR}+ not found${javas.length ? ` (found: ${javas.map((j) => j.version).join(', ')})` : ''}`);
    info('Options: a portable Java in perfsoak\'s own folder (recommended, no admin rights),');
    info(`or install system-wide: ${systemJavaInstallHint()}`);
  }

  if (maestro) ok(`Maestro ${maestro.version ?? ''} (${maestro.source}: ${maestro.bin})`);
  else {
    fail('Maestro not found');
    info(`perfsoak can download a pinned Maestro into ${toolsDir()} (asks first).`);
  }

  console.log(ready ? '\nReady.' : '\nNot ready yet: fix the items marked ✗.');
  return ready ? 0 : 1;
}
