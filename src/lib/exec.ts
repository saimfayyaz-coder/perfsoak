import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Wall time of the call in milliseconds. */
  ms: number;
  /** Set when the process could not start or was killed by the timeout. */
  error?: string;
}

export interface RunOptions {
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Needed on Windows to start .bat/.cmd files such as maestro.bat. */
  shell?: boolean;
}

/** Runs a program and collects its output. Never throws: failures come back in `error`. */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const start = performance.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: performance.now() - start, ...(error ? { error } : {}) });
    };

    let child;
    try {
      // With a shell, pass one pre-quoted command line instead of an args array (Node deprecates the latter).
      const [file, fileArgs] = opts.shell ? [[cmd, ...args].map(quoteArg).join(' '), []] : [cmd, args];
      child = spawn(file, fileArgs, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        windowsHide: true,
        shell: opts.shell ?? false,
      });
    } catch (e) {
      finish(null, e instanceof Error ? e.message : String(e));
      return;
    }

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          child.kill();
          finish(null, `timed out after ${opts.timeoutMs} ms`);
        }, opts.timeoutMs)
      : undefined;

    child.stdout?.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', (e) => finish(null, e.message));
    child.on('close', (code) => finish(code));
  });
}

/** Runs a program and writes its raw stdout to a file (for binary output such as screenshots). */
export function runToFile(cmd: string, args: string[], file: string, timeoutMs = 30_000): Promise<boolean> {
  return new Promise((resolve) => {
    const out = createWriteStream(file);
    const child = spawn(cmd, args, { windowsHide: true });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.pipe(out);
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      out.end(() => resolve(code === 0));
    });
  });
}

/** Quotes one argument for a shell command line when it contains spaces or shell characters. */
function quoteArg(arg: string): string {
  return /^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}

export const sleep =(ms: number) => new Promise<void>((r) => setTimeout(r, ms));
