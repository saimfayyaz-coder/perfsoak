import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { run } from '../lib/exec.ts';
import { heading, info, ok } from '../lib/out.ts';
import { findJavas, usableJava } from '../doctor/java.ts';
import { findMaestro, MAESTRO_PIN, pinnedMaestroDir } from '../doctor/maestro.ts';

/**
 * Downloads the pinned Maestro into ~/.perfsoak/tools/maestro/<version>.
 * Verifies the SHA-256 before unpacking and never touches PATH or system settings.
 * The Claude skill asks the user before calling this.
 */
export async function installMaestro(): Promise<number> {
  const dir = pinnedMaestroDir();
  const zip = join(dir, 'maestro.zip');
  heading(`Installing Maestro ${MAESTRO_PIN.version}`);
  info(`Into: ${dir}`);

  mkdirSync(dir, { recursive: true });
  const res = await fetch(MAESTRO_PIN.url);
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);

  const hash = createHash('sha256');
  const total = Number(res.headers.get('content-length')) || MAESTRO_PIN.sizeBytes;
  let done = 0;
  let lastShown = -1;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      done += chunk.length;
      const pct = Math.floor((done / total) * 10) * 10;
      if (pct !== lastShown) {
        lastShown = pct;
        info(`downloaded ${pct}% (${(done / 1e6).toFixed(0)} MB)`);
      }
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), meter, createWriteStream(zip));

  const digest = hash.digest('hex');
  if (digest !== MAESTRO_PIN.sha256) {
    rmSync(zip, { force: true });
    throw new Error(`Checksum mismatch: expected ${MAESTRO_PIN.sha256}, got ${digest}. The download was deleted.`);
  }
  ok('Checksum verified');

  // bsdtar (Windows 10+, macOS) unpacks zip files; most Linux systems have unzip.
  let unpack = await run('tar', ['-xf', zip, '-C', dir], { timeoutMs: 300_000 });
  if (unpack.code !== 0) unpack = await run('unzip', ['-q', '-o', zip, '-d', dir], { timeoutMs: 300_000 });
  if (unpack.code !== 0) throw new Error(`Could not unpack ${zip}: ${unpack.error ?? unpack.stderr}`);
  rmSync(zip, { force: true });
  if (!existsSync(join(dir, 'maestro'))) throw new Error(`Unexpected zip layout: no "maestro" folder in ${dir}`);

  const java = usableJava(await findJavas());
  const maestro = await findMaestro(java?.home ?? null);
  if (!maestro) throw new Error('Maestro was unpacked but does not start. Run `perfsoak doctor` for details.');
  ok(`Maestro ${maestro.version} ready: ${maestro.bin}`);
  return 0;
}
