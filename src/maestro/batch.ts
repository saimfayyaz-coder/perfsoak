import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import YAML from 'yaml';
import { run } from '../lib/exec.ts';
import { isWindows } from '../lib/paths.ts';
import type { Step } from '../journey/engine.ts';
import type { Selector, Store } from '../project/store.ts';
import { blockFile } from '../project/store.ts';

/** Marker label prefix. Maestro does not expand variables in labels, so secrets can never appear here. */
export const MARK = '@@ps';

/** Maestro has no plain sleep: waiting (optionally) for an element that never exists is one. */
const NEVER_ID = '__perfsoak_dwell__';

export interface BatchStep {
  /** Index in the run's step list. */
  index: number;
  step: Step;
}

export interface BatchPlan {
  /** Optional setup before the steps, e.g. launch + login. Its time is not charged to any block. */
  setup: object[];
  steps: BatchStep[];
  interruptsFlow: string | null;
}

const marker = (text: string) => ({ assertTrue: { condition: '${true}', label: `${MARK} ${text}` } });
const rel = (from: string, to: string) => relative(dirname(from), to).split('\\').join('/');

/** Writes one Maestro flow for a batch. Returns its path. */
export function writeBatchFlow(s: Store, file: string, plan: BatchPlan): string {
  const commands: object[] = [];
  if (plan.setup.length) commands.push(marker('setup'), ...plan.setup);
  for (const { index, step } of plan.steps) {
    commands.push(marker(`s ${index}`));
    if (step.kind === 'dwell') {
      commands.push({ extendedWaitUntil: { visible: { id: NEVER_ID }, timeout: step.seconds * 1000, optional: true } });
      continue;
    }
    if (plan.interruptsFlow) commands.push({ runFlow: { file: rel(file, join(s.dir, plan.interruptsFlow)) } });
    const flow = blockFile(s, step.block);
    if (!existsSync(flow)) throw new Error(`Block "${step.block}" has no flow file: ${flow}`);
    commands.push({
      runFlow: { file: rel(file, flow), ...(Object.keys(step.params).length ? { env: step.params } : {}) },
    });
  }
  commands.push(marker('end'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'appId: ${MAESTRO_APP_ID}\n---\n' + YAML.stringify(commands));
  return file;
}

/** Setup commands: start the app (optionally wiping its data) and log in or enter guest mode. */
export function setupCommands(
  s: Store,
  batchFile: string,
  opts: { clearState: boolean; stopApp: boolean; authFlow: string | null; loginScreen: Selector | null; homeBlock: string | null },
): object[] {
  const cmds: object[] = [
    { launchApp: { clearState: opts.clearState, stopApp: opts.stopApp, permissions: { all: 'allow' } } },
  ];
  if (opts.authFlow) {
    const file = rel(batchFile, join(s.dir, opts.authFlow));
    // After a wipe the login (or guest) screen is always there. Otherwise run the flow only when that
    // screen is showing; without a selector to check, skip it rather than log in twice.
    if (opts.clearState) cmds.push({ runFlow: { file } });
    else if (opts.loginScreen) cmds.push({ runFlow: { when: { visible: opts.loginScreen }, file } });
  }
  if (opts.homeBlock) cmds.push({ runFlow: { file: rel(batchFile, blockFile(s, opts.homeBlock)) } });
  return cmds;
}

// ---------- running ----------

export interface MaestroEnv {
  bin: string;
  javaHome: string | null;
  serial: string;
  appId: string;
  /** From secrets.env; passed as MAESTRO_<KEY> environment variables, never on the command line. */
  secrets: Record<string, string>;
}

export interface CommandRecord {
  name: string;
  label: string | null;
  status: string;
  startMs: number;
  durationMs: number;
  error: string | null;
}

export interface BatchResult {
  ok: boolean;
  exitCode: number | null;
  startedAt: number;
  endedAt: number;
  commands: CommandRecord[];
  /** Start time of each step index, from its marker. */
  stepStarts: Map<number, number>;
  setupStart: number | null;
  /** Time of the end marker, if the batch reached it. */
  endMarker: number | null;
  /** First failed top-level step, if any. */
  failure: { stepIndex: number | null; command: string; error: string; atMs: number } | null;
  debugDir: string;
  logTail: string;
}

function newestFile(dir: string, name: string): string | null {
  if (!existsSync(dir)) return null;
  let best: { path: string; mtime: number } | null = null;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === name) {
        const mtime = statSync(p).mtimeMs;
        if (!best || mtime > best.mtime) best = { path: p, mtime };
      }
    }
  };
  walk(dir);
  return (best as { path: string } | null)?.path ?? null;
}

/**
 * Maestro's debug files record commands after variables are filled in, so a typed password can end up
 * in commands.json or maestro.log. Replace every secret value in the text files with ***.
 */
function redactSecrets(dir: string, values: string[]): void {
  const secrets = values.filter((v) => v.length >= 3);
  if (!secrets.length || !existsSync(dir)) return;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(json|log|txt|yaml)$/i.test(e.name)) {
        const text = readFileSync(p, 'utf8');
        let out = text;
        for (const v of secrets) out = out.split(v).join('***');
        if (out !== text) writeFileSync(p, out);
      }
    }
  };
  walk(dir);
}

export function parseCommands(json: string): CommandRecord[] {
  const list = JSON.parse(json) as { command: Record<string, { label?: string } | null>; metadata?: Record<string, unknown> }[];
  return list.map((c) => {
    const name = Object.keys(c.command).find((k) => c.command[k]) ?? 'unknown';
    const m = (c.metadata ?? {}) as { status?: string; timestamp?: number; duration?: number; error?: { message?: string } };
    return {
      name,
      label: c.command[name]?.label ?? null,
      status: m.status ?? 'UNKNOWN',
      startMs: m.timestamp ?? 0,
      durationMs: m.duration ?? 0,
      error: m.error?.message ?? null,
    };
  });
}

/** Runs one batch flow and reads back every step's timing from Maestro's debug output. */
export async function runBatch(env: MaestroEnv, flowFile: string, debugDir: string, timeoutMs: number): Promise<BatchResult> {
  mkdirSync(debugDir, { recursive: true });
  const childEnv: NodeJS.ProcessEnv = { ...process.env, MAESTRO_APP_ID: env.appId };
  if (env.javaHome) childEnv.JAVA_HOME = env.javaHome;
  for (const [k, v] of Object.entries(env.secrets)) childEnv[`MAESTRO_${k}`] = v;

  const startedAt = Date.now();
  const r = await run(env.bin, ['--device', env.serial, 'test', '--debug-output', debugDir, flowFile], {
    timeoutMs,
    env: childEnv,
    shell: isWindows,
  });
  const endedAt = Date.now();
  redactSecrets(debugDir, Object.values(env.secrets));

  const commandsPath = newestFile(debugDir, 'commands.json');
  const commands = commandsPath ? parseCommands(readFileSync(commandsPath, 'utf8')) : [];
  const stepStarts = new Map<number, number>();
  let setupStart: number | null = null;
  let endMarker: number | null = null;
  let failure: BatchResult['failure'] = null;
  let currentStep: number | null = null;

  for (const c of commands) {
    if (c.label?.startsWith(`${MARK} `)) {
      const tag = c.label.slice(MARK.length + 1);
      if (tag === 'setup') setupStart = c.startMs;
      else if (tag === 'end') endMarker = c.startMs;
      else if (tag.startsWith('s ')) {
        currentStep = Number(tag.slice(2));
        stepStarts.set(currentStep, c.startMs);
      }
      continue;
    }
    if (!failure && c.status === 'FAILED') {
      failure = { stepIndex: currentStep, command: c.name, error: c.error ?? 'failed', atMs: c.startMs };
    }
  }
  const output = (r.stdout + r.stderr).split(/\r?\n/).filter((l) => l && !l.startsWith('WARNING'));
  if (!failure && endMarker === null) {
    // Maestro stopped without a failed step: timeout, lost device, or it never started.
    failure = {
      stepIndex: currentStep,
      command: 'maestro',
      error: r.error ?? (output.slice(-5).join(' | ') || `maestro exited with ${r.code}`),
      atMs: endedAt,
    };
  }
  return {
    ok: !failure && r.code === 0,
    exitCode: r.code,
    startedAt,
    endedAt,
    commands,
    stepStarts,
    setupStart,
    endMarker,
    failure,
    debugDir,
    logTail: output.slice(-40).join('\n'),
  };
}
