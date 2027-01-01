import { existsSync } from 'node:fs';
import { heading, info, ok, printJson } from '../lib/out.ts';
import { DEFAULT_CONFIG, ensureLayout, readConfig, store, writeConfig, type PerfsoakConfig } from '../project/store.ts';

export interface InitOptions {
  project?: string;
  pkg?: string;
  variant?: string;
  buildCommand?: string;
  buildCwd?: string;
  apk?: string;
  auth?: string;
  json: boolean;
}

/** Creates or updates .perfsoak/config.json. Only the values passed are changed. */
export function init(opts: InitOptions): number {
  const s = store(opts.project);
  ensureLayout(s);
  const existing = existsSync(s.config) ? readConfig(s) : null;
  if (!existing && !opts.pkg) throw new Error('First init needs --package <applicationId>.');
  const auth = opts.auth as PerfsoakConfig['auth']['mode'] | undefined;
  if (auth && !['none', 'login', 'guest'].includes(auth)) throw new Error('--auth must be none, login or guest');

  const config: PerfsoakConfig = {
    ...DEFAULT_CONFIG,
    ...existing,
    package: opts.pkg ?? existing!.package,
    variant: opts.variant ?? existing?.variant ?? null,
    build:
      opts.buildCommand || opts.apk
        ? {
            command: opts.buildCommand ?? existing?.build?.command ?? '',
            cwd: opts.buildCwd ?? existing?.build?.cwd ?? '.',
            apk: opts.apk ?? existing?.build?.apk ?? '',
          }
        : (existing?.build ?? null),
    auth: {
      ...DEFAULT_CONFIG.auth,
      ...existing?.auth,
      ...(auth ? { mode: auth } : {}),
      ...(auth === 'login' && !existing?.auth.loginFlow ? { loginFlow: 'setup/login.yaml' } : {}),
      ...(auth === 'guest' && !existing?.auth.guestFlow ? { guestFlow: 'setup/guest.yaml' } : {}),
    },
  };
  writeConfig(s, config);

  if (opts.json) printJson({ config: s.config, value: config });
  else {
    heading(existing ? 'Updated perfsoak config' : 'Created perfsoak config');
    ok(s.config);
    info(`package ${config.package}${config.variant ? ` (${config.variant})` : ''}, auth ${config.auth.mode}`);
    info(`Credentials go in ${s.secrets} (git-ignored). Flows, journeys and screens.json can be committed.`);
  }
  return 0;
}
