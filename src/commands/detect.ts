import { resolve } from 'node:path';
import { connectDevice, findAdb } from '../lib/adb.ts';
import { heading, info, printJson, warn } from '../lib/out.ts';
import { detectProject, relativeTo } from '../project/detect.ts';
import { readAppInfo } from '../device/profile.ts';

interface InstalledApp {
  versionName: string | null;
  versionCode: number | null;
  debuggable: boolean;
}

/**
 * Reads the project: framework, flavors, build variants, matching build scripts and existing APKs.
 * With a device connected it also marks which variants are installed. It never builds anything.
 */
export async function detect(opts: { project?: string; serial?: string; json: boolean }): Promise<number> {
  const root = resolve(opts.project ?? process.cwd());
  const project = detectProject(root);

  // What is installed on the phone under each variant's package, and whether it is a debug build.
  // Different variants can share a package (devDebug and devRelease), so the installed copy may not be this variant.
  const onDevice = new Map<string, InstalledApp>();
  const adbBin = await findAdb();
  if (adbBin) {
    try {
      const adb = await connectDevice(adbBin, opts.serial);
      for (const pkg of new Set(project.variants.map((v) => v.packageName).filter((p): p is string => !!p))) {
        const app = await readAppInfo(adb, pkg);
        if (app.installed) onDevice.set(pkg, { versionName: app.versionName, versionCode: app.versionCode, debuggable: app.debuggable });
      }
    } catch {
      // No device: detection still works without it.
    }
  }

  const variants = project.variants.map((v) => ({
    ...v,
    installedOnDevice: v.packageName ? (onDevice.get(v.packageName) ?? null) : null,
  }));

  if (opts.json) {
    printJson({ ...project, variants });
    return 0;
  }

  heading(`Project: ${root}`);
  info(`Framework: ${project.framework}${project.frameworkVersion ? ` ${project.frameworkVersion}` : ''}`);
  if (project.appModuleDir) info(`App module: ${relativeTo(root, project.appModuleDir)}`);
  if (project.gradle) {
    info(`applicationId: ${project.gradle.applicationId ?? '–'}`);
    info(`Flavors: ${project.gradle.flavors.map((f) => f.name).join(', ') || 'none'}`);
    info(`Release signing configured: ${project.gradle.hasReleaseSigning ? 'yes' : 'no'}`);
  }
  if (project.tooling.length) info(`Other tooling: ${project.tooling.join(', ')}`);

  const release = variants.filter((v) => v.buildType === 'release');
  if (release.length) {
    heading('Release variants (what soak runs should use)');
    for (const v of release) {
      const inst = v.installedOnDevice;
      const onPhone = inst ? `  [on phone: ${inst.debuggable ? 'a DEBUG build' : 'release build'} ${inst.versionName ?? ''}]` : '';
      info(`${v.name}  →  ${v.packageName ?? '?'}${onPhone}`);
      info(`    build: ${v.scripts.length ? `npm run ${v.scripts[0]}` : `gradlew ${v.gradleTask}`}`);
      info(`    apk:   ${v.apk ? `${relativeTo(root, v.apk.path)} (built ${v.apk.builtAt})` : 'not built yet'}`);
    }
  }
  for (const n of project.notes) warn(n);
  return 0;
}
