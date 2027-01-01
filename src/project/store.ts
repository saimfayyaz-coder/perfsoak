import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import YAML from 'yaml';

/**
 * Everything perfsoak keeps inside the app's project, under .perfsoak/.
 * flows, journeys and screens.json are meant to be committed; secrets.env, runs/ and inspect/ are git-ignored.
 */
export interface Store {
  root: string;
  dir: string;
  config: string;
  secrets: string;
  screens: string;
  blocks: string;
  setup: string;
  journeys: string;
  runs: string;
  inspect: string;
}

export function store(projectRoot = process.cwd()): Store {
  const root = resolve(projectRoot);
  const dir = join(root, '.perfsoak');
  return {
    root,
    dir,
    config: join(dir, 'config.json'),
    secrets: join(dir, 'secrets.env'),
    screens: join(dir, 'screens.json'),
    blocks: join(dir, 'blocks'),
    setup: join(dir, 'setup'),
    journeys: join(dir, 'journeys'),
    runs: join(dir, 'runs'),
    inspect: join(dir, 'inspect'),
  };
}

const GITIGNORE = ['# perfsoak: never commit credentials or run output', 'secrets.env', 'runs/', 'inspect/', ''].join('\n');

/** Creates the folder layout, the .gitignore and a secrets template. Never overwrites existing files. */
export function ensureLayout(s: Store): void {
  for (const d of [s.dir, s.blocks, s.setup, s.journeys, s.runs]) mkdirSync(d, { recursive: true });
  const ignore = join(s.dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, GITIGNORE);
  if (!existsSync(s.secrets)) {
    writeFileSync(
      s.secrets,
      [
        '# Test account for perfsoak. This file is git-ignored. Fill in the values yourself.',
        '# Flows read them as ${MAESTRO_PERFSOAK_USERNAME} and ${MAESTRO_PERFSOAK_PASSWORD}.',
        'PERFSOAK_USERNAME=',
        'PERFSOAK_PASSWORD=',
        '',
      ].join('\n'),
    );
  }
}

// ---------- config ----------

/** A Maestro selector, e.g. {"id": "login-username"} or {"text": "Log in"}. */
export type Selector = { id: string } | { text: string };

export interface PerfsoakConfig {
  version: 1;
  /** Android package of the app under test. */
  package: string;
  /** Build variant the package belongs to, e.g. stageRelease. Informational. */
  variant: string | null;
  build: { command: string; cwd: string; apk: string } | null;
  auth: {
    /** none: no login. login: log in with secrets.env. guest: enter guest mode. */
    mode: 'none' | 'login' | 'guest';
    /** Flow that logs in, relative to .perfsoak/ (e.g. setup/login.yaml). */
    loginFlow: string | null;
    /** Flow that enters guest mode. */
    guestFlow: string | null;
    /** Visible only on the login screen; used to log in again when a session expires. */
    loginScreen: Selector | null;
    /** The login needs a code or 2FA: do not wipe app data, keep the existing session. */
    manualLogin: boolean;
  };
  /** Screen id the app starts on after login, and the block that returns there from anywhere. */
  home: { screen: string; block: string } | null;
  /** Optional flow run before every block to dismiss pop-ups (rate us, update prompts). Relative to .perfsoak/. */
  interruptsFlow: string | null;
  /** Blocks per Maestro call. Each call costs ~15 s of start-up. */
  batchSize: number;
  sampling: { procMs: number; meminfoS: number; thermalS: number; gfxS: number };
  /** Actions that change data (post, send, delete) run only when true. */
  allowDataChanges: boolean;
}

export const DEFAULT_CONFIG: Omit<PerfsoakConfig, 'package'> = {
  version: 1,
  variant: null,
  build: null,
  auth: { mode: 'none', loginFlow: null, guestFlow: null, loginScreen: null, manualLogin: false },
  home: null,
  interruptsFlow: null,
  batchSize: 12,
  sampling: { procMs: 1000, meminfoS: 10, thermalS: 15, gfxS: 2 },
  allowDataChanges: false,
};

export function readConfig(s: Store): PerfsoakConfig {
  if (!existsSync(s.config)) throw new Error(`No ${s.config}. Run \`perfsoak init\` first.`);
  const raw = JSON.parse(readFileSync(s.config, 'utf8')) as Partial<PerfsoakConfig>;
  if (!raw.package) throw new Error(`${s.config} has no "package".`);
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    package: raw.package,
    auth: { ...DEFAULT_CONFIG.auth, ...raw.auth },
    sampling: { ...DEFAULT_CONFIG.sampling, ...raw.sampling },
  };
}

export function writeConfig(s: Store, config: PerfsoakConfig): void {
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(s.config, JSON.stringify(config, null, 2) + '\n');
}

// ---------- secrets ----------

/** Reads secrets.env (KEY=VALUE lines). Values are only ever passed to Maestro through the environment. */
export function readSecrets(s: Store): Record<string, string> {
  if (!existsSync(s.secrets)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(s.secrets, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m?.[1] || m[2] === undefined || line.trim().startsWith('#')) continue;
    let value = m[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (value) out[m[1]] = value;
  }
  return out;
}

// ---------- screens ----------

export interface ScreenAction {
  block: string;
  /** Fixed value or [min, max] range picked at random per use, e.g. {"COUNT": [3, 10]}. */
  params?: Record<string, string | number | [number, number]>;
  weight?: number;
}

export interface ScreenExit {
  to: string;
  block: string;
  weight?: number;
}

export interface Score {
  /** 0..1 */
  score: number;
  reasons: string[];
}

export interface Screen {
  id: string;
  name?: string;
  /** Reachable without logging in. */
  guest?: boolean;
  heavy?: Score;
  busy?: Score;
  /** Dwell range in seconds for random journeys. */
  dwellS?: [number, number];
  actions?: ScreenAction[];
  exits?: ScreenExit[];
}

export interface BlockMeta {
  /** Screen the block starts on. */
  screen?: string;
  changesData?: boolean;
  description?: string;
  /** ISO date of the last successful verify. */
  verified?: string | null;
}

export interface ScreenMap {
  home: string;
  screens: Screen[];
  blocks: Record<string, BlockMeta>;
  /** Screens that could not be reached while mapping, and why. */
  unreachable?: { name: string; reason: string }[];
}

export function readScreens(s: Store): ScreenMap {
  if (!existsSync(s.screens)) throw new Error(`No ${s.screens}. Map the app first (perf-map skill).`);
  const map = JSON.parse(readFileSync(s.screens, 'utf8')) as ScreenMap;
  map.blocks ??= {};
  return map;
}

export function writeScreens(s: Store, map: ScreenMap): void {
  writeFileSync(s.screens, JSON.stringify(map, null, 2) + '\n');
}

export const blockFile = (s: Store, block: string) => join(s.blocks, `${block}.yaml`);

export function listBlocks(s: Store): string[] {
  if (!existsSync(s.blocks)) return [];
  return readdirSync(s.blocks)
    .filter((f) => f.endsWith('.yaml'))
    .map((f) => basename(f, '.yaml'))
    .sort();
}

// ---------- journeys ----------

export type JourneyStepInput =
  | string
  | { block: string; params?: Record<string, string | number> }
  | { dwell: number }
  | Record<string, Record<string, string | number> | null>;

export interface JourneyFile {
  name: string;
  /** scripted: run steps in order. random: weighted walk over screens.json. mixed: steps first, then random. */
  kind: 'scripted' | 'random' | 'mixed';
  steps?: JourneyStepInput[];
  /** scripted: repeat the steps until the time is up. */
  loop?: boolean;
  /** random: go back home every N steps so the walk cannot get stuck. */
  homeEvery?: number;
  /** random: per-screen weight overrides (default: the busy score from screens.json). */
  weights?: Record<string, number>;
  /** random: screens to avoid. */
  exclude?: string[];
}

export function readJourney(s: Store, name: string): JourneyFile {
  const file = existsSync(name) ? name : join(s.journeys, name.endsWith('.yaml') ? name : `${name}.yaml`);
  if (!existsSync(file)) throw new Error(`Journey not found: ${file}`);
  const j = YAML.parse(readFileSync(file, 'utf8')) as JourneyFile;
  if (!j?.kind) throw new Error(`${file}: missing "kind" (scripted, random or mixed).`);
  j.name ??= basename(file, '.yaml');
  return j;
}
