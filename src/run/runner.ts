import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectDevice, findAdb, type Adb } from '../lib/adb.ts';
import { sleep } from '../lib/exec.ts';
import { findJavas, usableJava } from '../doctor/java.ts';
import { findMaestro } from '../doctor/maestro.ts';
import { readAppInfo, readDeviceProfile, type AppInfo, type DeviceProfile } from '../device/profile.ts';
import { resetGfxinfo } from '../collectors/gfxinfo.ts';
import { readBattery } from '../collectors/battery.ts';
import { JourneyEngine, type Step } from '../journey/engine.ts';
import { runBatch, setupCommands, writeBatchFlow, type BatchResult, type MaestroEnv } from '../maestro/batch.ts';
import { readSecrets, type JourneyFile, type PerfsoakConfig, type ScreenMap, type Store } from '../project/store.ts';
import { Sampler, type SampleData } from './sampler.ts';
import {
  appEventsSince,
  captureEvidence,
  changeSetting,
  clockOffsetMs,
  coldStartMs,
  deviceOnline,
  launcherActivity,
  restoreSettings,
  traceFor,
  type AppEvent,
  type SettingChange,
} from './phone.ts';

/** Limits that end a run early. The report is still written. */
export const STOP_RULES = {
  maxFailures: 20,
  /** A block is set aside after this many failures. */
  quarantineAfter: 3,
  /** Recoveries that fail in a row before giving up (crash loop or stuck app). */
  maxFailedRecoveries: 3,
  /** Thermal status: 3 = severe. */
  thermalStopStatus: 3,
  minBatteryPercent: 15,
  deviceLostWaitMs: 60_000,
};

export interface RunOptions {
  store: Store;
  config: PerfsoakConfig;
  map: ScreenMap | null;
  /** Journey to generate steps from. Either this or fixedSteps. */
  journey: JourneyFile | null;
  /** Exact steps to run (replay, verify, tour). */
  fixedSteps: Step[] | null;
  seed: number;
  /** Stop starting new batches after this long. Scripted journeys without loop may end earlier. */
  durationS: number;
  /** Start from a clean app (wipe data) and log in. False keeps the current session. */
  clean: boolean;
  weak: boolean;
  coldStarts: number;
  serial?: string;
  label: string;
  /** Print progress lines. */
  log: (msg: string) => void;
}

export type StepStatus = 'ok' | 'failed' | 'skipped';

export interface StepRecord {
  index: number;
  step: Step;
  batch: number;
  status: StepStatus;
  startT: number | null;
  endT: number | null;
}

export interface FailureRecord {
  n: number;
  t: number;
  stepIndex: number | null;
  block: string | null;
  screen: string | null;
  /** app: a real bug. test: the flow needs fixing. device: phone or tooling problem. */
  category: 'app' | 'test' | 'device';
  kind: 'crash' | 'anr' | 'app-died' | 'step-failed' | 'maestro' | 'device-lost';
  message: string;
  evidence: { dir: string; screenshot: string | null; maestroScreenshot: string | null; hierarchy: string | null; logcat: string | null; trace: string | null };
  replay: string;
  quarantined: boolean;
}

export interface RunMeta {
  id: string;
  label: string;
  tool: { name: 'perfsoak'; version: string };
  startedAt: string;
  endedAt: string | null;
  status: 'running' | 'completed' | 'stopped' | 'error';
  stopReason: string | null;
  device: DeviceProfile;
  app: AppInfo;
  package: string;
  variant: string | null;
  mode: PerfsoakConfig['auth']['mode'];
  clean: boolean;
  weak: boolean;
  seed: number;
  journey: JourneyFile | null;
  durationS: number;
  clockOffsetMs: number;
  coldStartMs: number[];
  settingsChanged: SettingChange[];
  batches: { n: number; startedAt: number; endedAt: number; ok: boolean; steps: number; debugDir: string }[];
  recoveries: { t: number; ok: boolean; reason: string }[];
  events: AppEvent[];
  trimMemoryAt: number[];
}

export interface RunOutput {
  dir: string;
  meta: RunMeta;
  steps: StepRecord[];
  failures: FailureRecord[];
  samples: SampleData;
}

const VERSION = '0.0.1';

function runId(label: string): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${label.replace(/[^\w.-]+/g, '_')}`;
}

/** Maestro saves a screenshot when a step fails; the newest PNG in its debug folder is that one. */
function latestPng(dir: string): string | null {
  if (!existsSync(dir)) return null;
  let best: { path: string; mtime: number } | null = null;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.png')) {
        const mtime = statSync(p).mtimeMs;
        if (!best || mtime > best.mtime) best = { path: p, mtime };
      }
    }
  };
  walk(dir);
  return (best as { path: string } | null)?.path ?? null;
}

export async function runSoak(opts: RunOptions): Promise<RunOutput> {
  const { store: s, config } = opts;
  const log = opts.log;

  // ---------- preflight ----------
  const adbBin = await findAdb();
  if (!adbBin) throw new Error('adb not found. Run `perfsoak doctor`.');
  const adb = await connectDevice(adbBin, opts.serial);
  const java = usableJava(await findJavas());
  if (!java) throw new Error('Java 17+ not found. Run `perfsoak doctor`.');
  const maestro = await findMaestro(java.home);
  if (!maestro) throw new Error('Maestro not found. Run `perfsoak install maestro`.');

  const app = await readAppInfo(adb, config.package);
  if (!app.installed) throw new Error(`${config.package} is not installed on ${adb.serial}.`);
  const screen = await adb.screenState();
  if (!screen.awake || screen.locked) {
    throw new Error(`The phone's screen is ${!screen.awake ? 'off' : 'locked'}. Unlock it, then run again.`);
  }
  const battery = await readBattery(adb);
  if (battery.level !== null && battery.level < STOP_RULES.minBatteryPercent && !battery.charging) {
    throw new Error(`Battery is at ${battery.level}% and not charging. Plug the phone in first.`);
  }

  const secrets = readSecrets(s);
  const authFlow =
    config.auth.mode === 'login' ? config.auth.loginFlow : config.auth.mode === 'guest' ? config.auth.guestFlow : null;
  if (config.auth.mode === 'login' && opts.clean && !config.auth.manualLogin) {
    if (!secrets.PERFSOAK_USERNAME || !secrets.PERFSOAK_PASSWORD) {
      throw new Error(`Login mode needs PERFSOAK_USERNAME and PERFSOAK_PASSWORD in ${s.secrets} (or run with --keep-session).`);
    }
  }
  if (authFlow && !existsSync(join(s.dir, authFlow))) throw new Error(`Auth flow not found: ${join(s.dir, authFlow)}`);
  const homeBlock = config.home?.block ?? null;

  const id = runId(opts.label);
  const dir = join(s.runs, id);
  mkdirSync(dir, { recursive: true });
  const device = await readDeviceProfile(adb);
  if (app.debuggable) log('! This is a debuggable build: results will be worse than a release build.');

  const meta: RunMeta = {
    id,
    label: opts.label,
    tool: { name: 'perfsoak', version: VERSION },
    startedAt: new Date().toISOString(),
    endedAt: null,
    status: 'running',
    stopReason: null,
    device,
    app,
    package: config.package,
    variant: config.variant,
    mode: config.auth.mode,
    clean: opts.clean,
    weak: opts.weak,
    seed: opts.seed,
    journey: opts.journey,
    durationS: opts.durationS,
    clockOffsetMs: await clockOffsetMs(adb),
    coldStartMs: [],
    settingsChanged: [],
    batches: [],
    recoveries: [],
    events: [],
    trimMemoryAt: [],
  };
  const steps: StepRecord[] = [];
  const failures: FailureRecord[] = [];
  const saveMeta = () => writeFileSync(join(dir, 'run.json'), JSON.stringify(meta, null, 2));
  saveMeta();

  const env: MaestroEnv = { bin: maestro.bin, javaHome: java.home, serial: adb.serial, appId: config.package, secrets };
  const sampler = new Sampler(adb, config.package, config.sampling, join(dir, 'samples.ndjson'));

  // Settings changed for the run are restored even on Ctrl+C.
  let restored = false;
  const restore = async () => {
    if (restored) return;
    restored = true;
    await restoreSettings(adb, meta.settingsChanged);
  };
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    log('Stopping after the current batch (Ctrl+C again to force)…');
    process.once('SIGINT', () => {
      void restore().finally(() => process.exit(130));
    });
  };
  process.once('SIGINT', onSigint);

  let trimTimer: NodeJS.Timeout | null = null;
  try {
    meta.settingsChanged.push(await changeSetting(adb, 'global', 'stay_on_while_plugged_in', '7'));
    // Password-manager sheets (autofill / Credential Manager) pop up over login fields and swallow typed text.
    meta.settingsChanged.push(await changeSetting(adb, 'secure', 'autofill_service', 'null'));
    if (opts.weak) {
      meta.settingsChanged.push(await changeSetting(adb, 'global', 'always_finish_activities', '1'));
      meta.settingsChanged.push(await changeSetting(adb, 'system', 'peak_refresh_rate', '60.0'));
      meta.settingsChanged.push(await changeSetting(adb, 'system', 'min_refresh_rate', '60.0'));
    }
    saveMeta();

    // ---------- setup: start clean, log in, go home ----------
    log(`Setup: ${opts.clean ? 'wipe app data, ' : ''}launch${authFlow ? `, ${config.auth.mode}` : ''}${homeBlock ? ', go home' : ''}`);
    const setupFile = join(dir, 'batches', 'setup.yaml');
    writeBatchFlow(s, setupFile, {
      setup: setupCommands(s, setupFile, {
        clearState: opts.clean,
        stopApp: true,
        authFlow,
        loginScreen: config.auth.loginScreen,
        homeBlock,
      }),
      steps: [],
      interruptsFlow: null,
    });
    const setup = await runBatch(env, setupFile, join(dir, 'maestro', 'setup'), 300_000);
    if (!setup.ok) throw new Error(`Setup failed: ${setup.failure?.error ?? 'unknown'} (see ${setup.debugDir})`);

    // ---------- cold starts ----------
    const activity = opts.coldStarts > 0 ? await launcherActivity(adb, config.package) : null;
    for (let i = 0; i < opts.coldStarts && activity; i++) {
      const ms = await coldStartMs(adb, config.package, activity);
      if (ms !== null) meta.coldStartMs.push(ms);
      await sleep(3_000);
    }
    if (meta.coldStartMs.length) log(`Cold start: ${meta.coldStartMs.join(', ')} ms`);
    if (activity && opts.coldStarts > 0) await sleep(2_000);

    // ---------- soak ----------
    await resetGfxinfo(adb, config.package).catch(() => undefined);
    sampler.start();
    if (opts.weak) {
      trimTimer = setInterval(() => {
        meta.trimMemoryAt.push(Date.now());
        void adb.shell(`am send-trim-memory ${config.package} RUNNING_CRITICAL`);
      }, 60_000);
    }

    const engine = opts.journey
      ? new JourneyEngine({
          journey: opts.journey,
          map: opts.map,
          seed: opts.seed,
          homeBlock,
          guestMode: config.auth.mode === 'guest',
          allowDataChanges: config.allowDataChanges,
        })
      : null;
    const fixed = opts.fixedSteps ? [...opts.fixedSteps] : null;
    const nextStep = (): Step | null => (fixed ? (fixed.shift() ?? null) : engine!.next());

    const started = Date.now();
    const blockFailures = new Map<string, number>();
    let failedRecoveries = 0;
    let batchNo = 0;
    let finished = false;

    while (!finished) {
      if (interrupted) {
        meta.stopReason = 'interrupted';
        break;
      }
      if (!fixed && Date.now() - started >= opts.durationS * 1000) break;
      const stop = await checkStopRules(adb, sampler.data);
      if (stop) {
        meta.stopReason = stop;
        log(`Stopping: ${stop}`);
        break;
      }

      // Build the next batch.
      const batch: StepRecord[] = [];
      while (batch.length < config.batchSize) {
        const step = nextStep();
        if (!step) {
          finished = true;
          break;
        }
        const rec: StepRecord = { index: steps.length, step, batch: batchNo, status: 'skipped', startT: null, endT: null };
        steps.push(rec);
        batch.push(rec);
      }
      if (!batch.length) break;

      const flow = join(dir, 'batches', `batch-${String(batchNo).padStart(3, '0')}.yaml`);
      writeBatchFlow(s, flow, {
        setup: [],
        steps: batch.map((r) => ({ index: r.index, step: r.step })),
        interruptsFlow: config.interruptsFlow,
      });
      const dwellMs = batch.reduce((n, r) => n + (r.step.kind === 'dwell' ? r.step.seconds * 1000 : 0), 0);
      const timeout = 120_000 + dwellMs + batch.length * 90_000;
      log(`Batch ${batchNo}: steps ${batch[0]!.index}–${batch.at(-1)!.index} (${describe(batch)})`);
      const result = await runBatch(env, flow, join(dir, 'maestro', `batch-${String(batchNo).padStart(3, '0')}`), timeout);
      meta.batches.push({ n: batchNo, startedAt: result.startedAt, endedAt: result.endedAt, ok: result.ok, steps: batch.length, debugDir: result.debugDir });
      applyTimings(batch, result);

      // Crashes or ANRs can happen without failing a Maestro step (e.g. during a dwell).
      const events = await appEventsSince(adb, config.package, result.startedAt, meta.clockOffsetMs).catch(() => []);
      const newEvents = events.filter((e) => !meta.events.some((m) => m.t === e.t && m.type === e.type));
      meta.events.push(...newEvents);

      if (result.failure || newEvents.length) {
        const failure = await handleFailure({
          adb,
          pkg: config.package,
          dir,
          runIdValue: id,
          result,
          batch,
          events: newEvents,
          offsetMs: meta.clockOffsetMs,
          n: failures.length + 1,
        });
        if (failure.block) {
          const count = (blockFailures.get(failure.block) ?? 0) + 1;
          blockFailures.set(failure.block, count);
          if (count >= STOP_RULES.quarantineAfter && failure.block !== homeBlock) {
            engine?.quarantine(failure.block);
            failure.quarantined = true;
          }
        }
        failures.push(failure);
        log(`  ✗ ${failure.category} problem (${failure.kind}) at step ${failure.stepIndex ?? '?'} ${failure.block ?? ''}: ${failure.message.slice(0, 140)}`);
        if (failures.length >= STOP_RULES.maxFailures) {
          meta.stopReason = `too many failures (${failures.length})`;
          break;
        }
        if (failure.kind === 'device-lost') {
          meta.stopReason = 'device lost';
          break;
        }

        // Recover only when the batch did not finish (a crash during a finished batch may have been relaunched already).
        if (result.failure) {
          const ok = await recover(s, env, adb, dir, batchNo, config, authFlow, homeBlock, meta);
          failedRecoveries = ok ? 0 : failedRecoveries + 1;
          if (failedRecoveries >= STOP_RULES.maxFailedRecoveries) {
            meta.stopReason = 'cannot recover (crash loop or stuck app)';
            break;
          }
          engine?.resetToHome();
        }

        // Fixed step lists (verify, tour): the rest of the failed batch was not run. Continue from the
        // next step that starts at home, so later blocks still get checked.
        if (fixed && result.failure) {
          const notRun = batch.filter((r) => r.status === 'skipped');
          const resumeAt = notRun.findIndex((r) => r.step.kind === 'block' && r.step.block === homeBlock);
          if (resumeAt !== -1) fixed.unshift(...notRun.slice(resumeAt).map((r) => r.step));
        }
      }
      batchNo++;
      saveMeta();
    }

    if (!meta.stopReason && interrupted) meta.stopReason = 'interrupted';
    meta.status = meta.stopReason ? 'stopped' : 'completed';
  } catch (e) {
    meta.status = 'error';
    meta.stopReason = e instanceof Error ? e.message : String(e);
    throw e;
  } finally {
    if (trimTimer) clearInterval(trimTimer);
    await sampler.stop();
    await restore();
    process.removeListener('SIGINT', onSigint);
    meta.endedAt = new Date().toISOString();
    saveMeta();
    writeFileSync(join(dir, 'steps.json'), JSON.stringify(steps, null, 2));
    writeFileSync(join(dir, 'failures.json'), JSON.stringify(failures, null, 2));
  }
  return { dir, meta, steps, failures, samples: sampler.data };
}

function describe(batch: StepRecord[]): string {
  const names = batch.map((r) => (r.step.kind === 'dwell' ? `dwell ${r.step.seconds}s` : r.step.block));
  return names.length > 4 ? `${names.slice(0, 4).join(', ')}, +${names.length - 4}` : names.join(', ');
}

/** Fills each step's start and end from the batch's markers. */
function applyTimings(batch: StepRecord[], result: BatchResult): void {
  const lastCommandEnd = result.commands.reduce((m, c) => Math.max(m, c.startMs + c.durationMs), result.startedAt);
  for (let i = 0; i < batch.length; i++) {
    const rec = batch[i]!;
    const start = result.stepStarts.get(rec.index);
    if (start === undefined) continue; // never reached
    rec.startT = start;
    const nextStart = batch.slice(i + 1).map((r) => result.stepStarts.get(r.index)).find((t) => t !== undefined);
    rec.endT = nextStart ?? result.endMarker ?? lastCommandEnd;
    rec.status = result.failure?.stepIndex === rec.index ? 'failed' : 'ok';
  }
}

async function checkStopRules(adb: Adb, data: SampleData): Promise<string | null> {
  if (!(await deviceOnline(adb))) {
    const until = Date.now() + STOP_RULES.deviceLostWaitMs;
    while (Date.now() < until) {
      await sleep(5_000);
      if (await deviceOnline(adb)) break;
    }
    if (!(await deviceOnline(adb))) return 'device lost';
  }
  const thermal = data.thermal.at(-1);
  if (thermal?.status !== null && thermal?.status !== undefined && thermal.status >= STOP_RULES.thermalStopStatus) {
    return `phone overheating (thermal status ${thermal.status})`;
  }
  const battery = data.battery.at(-1);
  if (battery?.level !== null && battery?.level !== undefined && battery.level < STOP_RULES.minBatteryPercent && battery.charging === false) {
    return `battery low (${battery.level}%)`;
  }
  const screen = await adb.screenState();
  if (!screen.awake) await adb.shell('input keyevent KEYCODE_WAKEUP');
  const after = screen.awake ? screen : await adb.screenState();
  if (after.locked) return 'screen locked';
  return null;
}

async function handleFailure(a: {
  adb: Adb;
  pkg: string;
  dir: string;
  runIdValue: string;
  result: BatchResult;
  batch: StepRecord[];
  events: AppEvent[];
  offsetMs: number;
  n: number;
}): Promise<FailureRecord> {
  const { adb, result } = a;
  const f = result.failure;
  const event = a.events.find((e) => e.type === 'crash') ?? a.events.find((e) => e.type === 'anr') ?? null;
  // A crash belongs to the step that was running when it happened, which can be before the step Maestro reports failing.
  const runningAt = (t: number) => a.batch.find((r) => r.startT !== null && t >= r.startT && t <= (r.endT ?? Infinity))?.index ?? null;
  const stepIndex = (event ? runningAt(event.t) : null) ?? f?.stepIndex ?? null;
  const rec = a.batch.find((r) => r.index === stepIndex) ?? null;
  const block = rec?.step.kind === 'block' ? rec.step.block : null;
  const alive = (await adb.pidOf(a.pkg)) !== null;
  const online = await deviceOnline(adb);

  let category: FailureRecord['category'];
  let kind: FailureRecord['kind'];
  let message: string;
  if (!online) {
    category = 'device';
    kind = 'device-lost';
    message = 'adb lost the device';
  } else if (event) {
    category = 'app';
    kind = event.type;
    message = event.detail || event.type;
  } else if (!alive) {
    category = 'app';
    kind = 'app-died';
    message = `The app process ended without a crash report${f ? ` (Maestro: ${f.error})` : ''}`;
  } else if (f?.command === 'maestro') {
    category = 'device';
    kind = 'maestro';
    message = f.error;
  } else {
    category = 'test';
    kind = 'step-failed';
    message = f?.error ?? 'step failed';
  }

  const evDir = join(a.dir, 'failures', String(a.n).padStart(3, '0'));
  const evidence = online ? await captureEvidence(adb, evDir) : { screenshot: null, hierarchy: null, logcat: '' };
  let trace: string | null = null;
  if (event && online) {
    const text = await traceFor(adb, a.pkg, event, a.offsetMs).catch(() => '');
    if (text) {
      trace = join(evDir, event.type === 'crash' ? 'crash.txt' : 'anr.txt');
      writeFileSync(trace, text);
    }
  }
  return {
    n: a.n,
    t: event?.t ?? f?.atMs ?? Date.now(),
    stepIndex,
    block,
    screen: rec?.step.screen ?? null,
    category,
    kind,
    message,
    evidence: {
      dir: evDir,
      screenshot: evidence.screenshot,
      maestroScreenshot: latestPng(result.debugDir),
      hierarchy: evidence.hierarchy,
      logcat: evidence.logcat || null,
      trace,
    },
    replay: `perfsoak replay --run ${a.runIdValue}${stepIndex !== null ? ` --until ${stepIndex}` : ''}`,
    quarantined: false,
  };
}

/** Back to a known state: relaunch if needed, log in again if the login screen shows, go home. */
async function recover(
  s: Store,
  env: MaestroEnv,
  adb: Adb,
  dir: string,
  batchNo: number,
  config: PerfsoakConfig,
  authFlow: string | null,
  homeBlock: string | null,
  meta: RunMeta,
): Promise<boolean> {
  const alive = (await adb.pidOf(config.package)) !== null;
  if (alive) await adb.shell('input keyevent KEYCODE_BACK');
  const file = join(dir, 'batches', `recover-${String(batchNo).padStart(3, '0')}.yaml`);
  writeBatchFlow(s, file, {
    setup: setupCommands(s, file, {
      clearState: false,
      stopApp: !alive,
      authFlow,
      loginScreen: config.auth.loginScreen,
      homeBlock,
    }),
    steps: [],
    interruptsFlow: null,
  });
  const r = await runBatch(env, file, join(dir, 'maestro', `recover-${String(batchNo).padStart(3, '0')}`), 240_000);
  meta.recoveries.push({ t: Date.now(), ok: r.ok, reason: r.failure?.error ?? 'ok' });
  return r.ok;
}
