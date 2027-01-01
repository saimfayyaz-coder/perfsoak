import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseAppBuildGradle, type GradleAppModule } from './gradle.ts';

export type Framework = 'react-native' | 'native-android' | 'flutter' | 'unknown';

export interface BuildVariant {
  /** e.g. devRelease */
  name: string;
  flavor: string | null;
  buildType: string;
  packageName: string | null;
  /** Gradle task that builds the APK, e.g. assembleDevRelease. */
  gradleTask: string;
  /** package.json scripts that run this task. */
  scripts: string[];
  /** Newest APK already built for this variant, if any. */
  apk: { path: string; builtAt: string } | null;
}

export interface ProjectInfo {
  root: string;
  framework: Framework;
  frameworkVersion: string | null;
  androidDir: string | null;
  appModuleDir: string | null;
  gradle: GradleAppModule | null;
  variants: BuildVariant[];
  /** Other tooling worth knowing about: fastlane, Maestro flows, other e2e tools. */
  tooling: string[];
  notes: string[];
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function findAppModule(androidDir: string): string | null {
  for (const f of ['app/build.gradle', 'app/build.gradle.kts']) {
    if (existsSync(join(androidDir, f))) return join(androidDir, 'app');
  }
  // Fall back to any module applying the Android application plugin.
  for (const entry of readdirSync(androidDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const f of ['build.gradle', 'build.gradle.kts']) {
      const p = join(androidDir, entry.name, f);
      if (existsSync(p) && /com\.android\.application/.test(readFileSync(p, 'utf8'))) return join(androidDir, entry.name);
    }
  }
  return null;
}

function newestApk(dir: string): { path: string; builtAt: string } | null {
  if (!existsSync(dir)) return null;
  const apks = readdirSync(dir)
    .filter((f) => f.endsWith('.apk'))
    .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtime }))
    .sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
  const top = apks[0];
  return top ? { path: top.path, builtAt: top.mtime.toISOString() } : null;
}

export function detectProject(root: string): ProjectInfo {
  const info: ProjectInfo = {
    root,
    framework: 'unknown',
    frameworkVersion: null,
    androidDir: null,
    appModuleDir: null,
    gradle: null,
    variants: [],
    tooling: [],
    notes: [],
  };

  const pkgJson = readJson(join(root, 'package.json'));
  const deps = { ...(pkgJson?.dependencies as object), ...(pkgJson?.devDependencies as object) } as Record<string, string>;
  const scripts = (pkgJson?.scripts ?? {}) as Record<string, string>;

  if (existsSync(join(root, 'pubspec.yaml'))) {
    info.framework = 'flutter';
    info.notes.push('Flutter is not supported yet: frame stats need a different source. Memory, CPU and crashes would still work.');
  } else if (deps['react-native']) {
    info.framework = 'react-native';
    info.frameworkVersion = deps['react-native'] ?? null;
  }

  // React Native keeps the Android project in android/; a native project is the Android project itself.
  const nested = join(root, 'android');
  const androidDir = ['settings.gradle', 'settings.gradle.kts'].some((f) => existsSync(join(nested, f))) ? nested : root;
  const appModule = existsSync(androidDir) ? findAppModule(androidDir) : null;
  if (appModule) {
    info.androidDir = androidDir;
    info.appModuleDir = appModule;
    if (info.framework === 'unknown') info.framework = 'native-android';
    const gradleFile = ['build.gradle', 'build.gradle.kts'].map((f) => join(appModule, f)).find(existsSync)!;
    info.gradle = parseAppBuildGradle(readFileSync(gradleFile, 'utf8'));
  } else {
    info.notes.push('No Android app module found (looked for app/build.gradle or a module using com.android.application).');
  }

  if (info.gradle && appModule) {
    const g = info.gradle;
    const flavors = g.flavors.length ? g.flavors : [null];
    for (const flavor of flavors) {
      for (const bt of g.buildTypes) {
        const name = flavor ? `${flavor.name}${cap(bt.name)}` : bt.name;
        const appId = flavor?.applicationId ?? g.applicationId;
        const packageName = appId ? `${appId}${flavor?.applicationIdSuffix ?? ''}${bt.applicationIdSuffix ?? ''}` : null;
        const gradleTask = `assemble${cap(name)}`;
        const apkDir = flavor
          ? join(appModule, 'build', 'outputs', 'apk', flavor.name, bt.name)
          : join(appModule, 'build', 'outputs', 'apk', bt.name);
        info.variants.push({
          name,
          flavor: flavor?.name ?? null,
          buildType: bt.name,
          packageName,
          gradleTask,
          scripts: Object.entries(scripts)
            .filter(([, cmd]) => new RegExp(`\\b${gradleTask}\\b`).test(cmd))
            .map(([key]) => key),
          apk: newestApk(apkDir),
        });
      }
    }
    if (!g.hasReleaseSigning) info.notes.push('No release signing config found: release builds may be signed with the debug key.');
  }

  if (existsSync(join(root, 'fastlane')) || (info.androidDir && existsSync(join(info.androidDir, 'fastlane')))) {
    info.tooling.push('fastlane');
  }
  if (existsSync(join(root, '.maestro'))) info.tooling.push('maestro flows (.maestro/)');
  for (const tool of ['detox', 'mobilewright', 'appium']) {
    if (Object.keys(deps).some((d) => d.includes(tool))) info.tooling.push(`${tool} (e2e)`);
  }
  return info;
}

export const relativeTo = (root: string, path: string) => relative(root, path) || '.';
