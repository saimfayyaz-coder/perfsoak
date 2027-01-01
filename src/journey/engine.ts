import type { JourneyFile, JourneyStepInput, Screen, ScreenMap } from '../project/store.ts';

export type Step =
  | { kind: 'block'; block: string; params: Record<string, string>; screen: string | null }
  | { kind: 'dwell'; seconds: number; screen: string | null };

/** Small seeded PRNG (mulberry32): the same seed always gives the same journey. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const newSeed = () => Math.floor(Math.random() * 1_000_000);

export interface EngineOptions {
  journey: JourneyFile;
  map: ScreenMap | null;
  seed: number;
  /** The block that returns to the home screen from anywhere. */
  homeBlock: string | null;
  guestMode: boolean;
  allowDataChanges: boolean;
}

/** Tuning for random walks. Kept together so it is easy to find and adjust. */
export const WALK = {
  defaultDwellS: [5, 20] as [number, number],
  defaultHomeEvery: 8,
  defaultScore: 0.5,
};

/**
 * Produces journey steps one at a time. Scripted journeys without `loop` end (next() returns null);
 * looping and random journeys never end: the runner stops asking when time is up.
 */
export class JourneyEngine {
  private readonly opts: EngineOptions;
  private readonly random: () => number;
  private readonly queue: Step[] = [];
  private readonly quarantined = new Set<string>();
  private scriptedIndex = 0;
  private scriptedDone = false;
  private screen: string | null;
  private stepsSinceHome = 0;

  constructor(opts: EngineOptions) {
    this.opts = opts;
    this.random = rng(opts.seed);
    this.screen = opts.map?.home ?? null;
    if (opts.journey.kind !== 'scripted' && !opts.map) throw new Error('Random journeys need screens.json.');
  }

  /** Stop using a block (it failed too often). */
  quarantine(block: string): void {
    this.quarantined.add(block);
  }

  /** Tell the engine where the app really is, e.g. after recovery to the home screen. */
  resetToHome(): void {
    this.screen = this.opts.map?.home ?? null;
    this.stepsSinceHome = 0;
    this.queue.length = 0;
  }

  next(): Step | null {
    const { journey } = this.opts;
    const useScripted = journey.kind === 'scripted' || (journey.kind === 'mixed' && !this.scriptedDone);
    if (useScripted) {
      const step = this.nextScripted();
      if (step) return step;
      if (journey.kind === 'scripted') return null;
    }
    return this.nextRandom();
  }

  // ---------- scripted ----------

  private nextScripted(): Step | null {
    const steps = this.opts.journey.steps ?? [];
    while (steps.length) {
      if (this.scriptedIndex >= steps.length) {
        if (this.opts.journey.kind === 'scripted' && this.opts.journey.loop) this.scriptedIndex = 0;
        else {
          this.scriptedDone = true;
          return null;
        }
      }
      const step = this.toStep(steps[this.scriptedIndex++]!);
      if (step.kind === 'block' && !this.allowed(step.block)) continue;
      return step;
    }
    this.scriptedDone = true;
    return null;
  }

  private toStep(input: JourneyStepInput): Step {
    if (typeof input === 'string') return this.blockStep(input, {});
    if ('dwell' in input && typeof input.dwell === 'number') return { kind: 'dwell', seconds: input.dwell, screen: this.screen };
    if ('block' in input && typeof input.block === 'string') {
      return this.blockStep(input.block, (input as { params?: Record<string, string | number> }).params ?? {});
    }
    // Shorthand: { "feed.scroll": { COUNT: 10 } }
    const [name, params] = Object.entries(input)[0] ?? [];
    if (!name) throw new Error(`Empty journey step: ${JSON.stringify(input)}`);
    return this.blockStep(name, (params as Record<string, string | number> | null) ?? {});
  }

  private blockStep(block: string, params: Record<string, string | number | [number, number]>): Step {
    const step: Step = { kind: 'block', block, params: this.resolveParams(params), screen: this.screen };
    this.afterBlock(block);
    return step;
  }

  /** Works out which screen the app is on after a block, using screens.json. */
  private afterBlock(block: string): void {
    const map = this.opts.map;
    if (!map) return;
    if (block === this.opts.homeBlock) {
      this.screen = map.home;
      this.stepsSinceHome = 0;
      return;
    }
    const current = map.screens.find((s) => s.id === this.screen);
    // Tab-style blocks work from many screens; if this screen doesn't list it, any exit using the same block says where it lands.
    const exit =
      current?.exits?.find((e) => e.block === block) ?? map.screens.flatMap((s) => s.exits ?? []).find((e) => e.block === block);
    if (exit) this.screen = exit.to;
    else if (map.blocks[block]?.screen) this.screen = map.blocks[block]!.screen!;
    this.stepsSinceHome++;
  }

  // ---------- random ----------

  private nextRandom(): Step {
    if (!this.queue.length) this.planVisit();
    return this.queue.shift()!;
  }

  /** One visit to the current screen: some actions, a dwell, then leave. Heavier and busier screens get more. */
  private planVisit(): void {
    const map = this.opts.map!;
    const screen = map.screens.find((s) => s.id === this.screen) ?? map.screens.find((s) => s.id === map.home);
    if (!screen) throw new Error(`screens.json has no home screen "${map.home}".`);
    this.screen = screen.id;

    const heavy = screen.heavy?.score ?? WALK.defaultScore;
    const busy = this.weightOf(screen);
    const actions = (screen.actions ?? []).filter((a) => this.allowed(a.block));
    const count = actions.length ? 1 + Math.floor(this.random() * (1 + Math.round(2 * heavy))) : 0;
    for (let i = 0; i < count; i++) {
      const a = this.pick(actions, (x) => x.weight ?? 1)!;
      this.queue.push(this.blockStep(a.block, a.params ?? {}));
    }

    const [min, max] = screen.dwellS ?? WALK.defaultDwellS;
    const dwell = Math.round((min + this.random() * (max - min)) * (0.5 + busy));
    if (dwell > 0) this.queue.push({ kind: 'dwell', seconds: dwell, screen: screen.id });

    const homeEvery = this.opts.journey.homeEvery ?? WALK.defaultHomeEvery;
    const exits = (screen.exits ?? []).filter((e) => this.allowed(e.block) && this.screenAllowed(e.to));
    const goHome = this.opts.homeBlock && (this.stepsSinceHome >= homeEvery || !exits.length) && screen.id !== map.home;
    if (goHome) {
      this.queue.push(this.blockStep(this.opts.homeBlock!, {}));
      return;
    }
    const exit = this.pick(exits, (e) => (e.weight ?? 1) * this.weightOf(map.screens.find((s) => s.id === e.to)));
    if (exit) this.queue.push(this.blockStep(exit.block, {}));
  }

  private weightOf(screen: Screen | undefined): number {
    if (!screen) return WALK.defaultScore;
    return this.opts.journey.weights?.[screen.id] ?? screen.busy?.score ?? WALK.defaultScore;
  }

  private screenAllowed(id: string): boolean {
    if (this.opts.journey.exclude?.includes(id)) return false;
    const screen = this.opts.map?.screens.find((s) => s.id === id);
    return !(this.opts.guestMode && screen?.guest === false);
  }

  private allowed(block: string): boolean {
    if (this.quarantined.has(block)) return false;
    return this.opts.allowDataChanges || !this.opts.map?.blocks[block]?.changesData;
  }

  private pick<T>(items: T[], weight: (t: T) => number): T | null {
    const total = items.reduce((sum, i) => sum + Math.max(0, weight(i)), 0);
    if (!items.length || total <= 0) return items[0] ?? null;
    let r = this.random() * total;
    for (const item of items) {
      r -= Math.max(0, weight(item));
      if (r <= 0) return item;
    }
    return items.at(-1)!;
  }

  private resolveParams(params: Record<string, string | number | [number, number]>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) {
      out[k] = Array.isArray(v) ? String(Math.round(v[0] + this.random() * (v[1] - v[0]))) : String(v);
    }
    return out;
  }
}
