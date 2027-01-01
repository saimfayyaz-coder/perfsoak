#!/usr/bin/env node
import { flagNumber, flagString, parseArgs } from './lib/args.ts';
import { buildApp, installApp } from './commands/app.ts';
import { compare } from './commands/compare.ts';
import { detect } from './commands/detect.ts';
import { device } from './commands/device.ts';
import { doctor } from './commands/doctor.ts';
import { init } from './commands/init.ts';
import { inspect } from './commands/inspect.ts';
import { installMaestro } from './commands/install.ts';
import { probe } from './commands/probe.ts';
import { replayCommand, reportCommand, runCommand, tourCommand, verifyCommand } from './commands/run.ts';

const HELP = `perfsoak: soak-test Android apps on a real phone

Usage: perfsoak <command> [options]

Setup
  doctor                   Check Node, adb, Java, Maestro and the connected phone
  install maestro          Download the pinned Maestro into ~/.perfsoak/tools (checksum-verified, PATH untouched)
  detect                   Read the project: framework, flavors, release variants, build scripts, APKs
  init                     Create/update .perfsoak/config.json
    --package <id> --variant <name> --build-command "<cmd>" --build-cwd <dir> --apk <path> --auth none|login|guest
  build                    Run the project's build command from config.json
  install app              Install the configured APK
    --apk <path>             Override the APK
    --allow-uninstall        Allow uninstalling first when signing keys differ (deletes app data on the phone)
  device                   Phone profile (and app version with --package)

Mapping (used by the Claude skills)
  inspect                  Summarise the current screen: ids, tappable items, lists, view count
    --screenshot             Also save a screenshot
    --all                    Include views from other packages (dialogs, system UI)
  verify [block...]        Run each block from the home screen and mark it verified in screens.json
  tour                     Visit every screen once (action + dwell) and measure it
    --seconds <s>            Dwell per screen, default 10

Running
  run --journey <name>     Soak run
    --duration <min>         Default 30
    --seed <n>               Replay the same random session
    --keep-session           Do not wipe app data / log in again
    --weak                   Weak-phone mode: Don't keep activities, 60 Hz, memory-pressure signals
    --cold-starts <n>        Cold start measurements before the soak, default 3
  replay --run <id>        Re-run a recorded run's steps
    --until <step>           Stop after this step (leaves the app there)
  report [--run <id>]      Rebuild results.json and report.html (default: newest run)
  compare <runA> <runB>    Per-screen differences, B compared with A

  probe --package <id>     Phase 0 sampler (memory, CPU, frames, collector cost)
    --duration <s> --interval <ms> --meminfo-every <s> --thermal-every <s> --scroll --out <dir>

Common options
  --project <dir>          App project root (default: current folder)
  --serial <id>            Device to use when several are connected
  --json                   Machine-readable output (used by the Claude skills)
`;

async function main(): Promise<number> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  const json = flags.json === true;
  const serial = flagString(flags, 'serial');
  const project = flagString(flags, 'project');

  switch (command) {
    case 'doctor':
      return doctor(json);
    case 'install': {
      const [what] = positionals;
      if (what === 'maestro') return installMaestro();
      if (what === 'app') return installApp({ project, serial, apk: flagString(flags, 'apk'), allowUninstall: flags['allow-uninstall'] === true });
      throw new Error('Usage: perfsoak install maestro | perfsoak install app');
    }
    case 'detect':
      return detect({ project, serial, json });
    case 'init':
      return init({
        project,
        pkg: flagString(flags, 'package'),
        variant: flagString(flags, 'variant'),
        buildCommand: flagString(flags, 'build-command'),
        buildCwd: flagString(flags, 'build-cwd'),
        apk: flagString(flags, 'apk'),
        auth: flagString(flags, 'auth'),
        json,
      });
    case 'build':
      return buildApp({ project });
    case 'device':
      return device({ serial, pkg: flagString(flags, 'package'), json });
    case 'inspect':
      return inspect({ project, serial, pkg: flagString(flags, 'package'), screenshot: flags.screenshot === true, all: flags.all === true, json });
    case 'verify':
      return verifyCommand({ project, serial, blocks: positionals, json });
    case 'tour':
      return tourCommand({ project, serial, seconds: flagNumber(flags, 'seconds', 10), json });
    case 'run':
      return runCommand({
        project,
        serial,
        journey: flagString(flags, 'journey'),
        durationMin: flagNumber(flags, 'duration', 30),
        seed: flags.seed !== undefined ? flagNumber(flags, 'seed', 0) : undefined,
        keepSession: flags['keep-session'] === true,
        weak: flags.weak === true,
        coldStarts: flagNumber(flags, 'cold-starts', 3),
        json,
      });
    case 'replay': {
      const run = flagString(flags, 'run');
      if (!run) throw new Error('replay needs --run <id>');
      return replayCommand({ project, serial, run, until: flags.until !== undefined ? flagNumber(flags, 'until', 0) : undefined, json });
    }
    case 'report':
      return reportCommand({ project, run: flagString(flags, 'run'), json });
    case 'compare': {
      const [a, b] = positionals;
      if (!a || !b) throw new Error('Usage: perfsoak compare <runA> <runB>');
      return compare({ project, a, b, json });
    }
    case 'probe': {
      const pkg = flagString(flags, 'package');
      if (!pkg) throw new Error('probe needs --package <applicationId>');
      return probe({
        pkg,
        serial,
        durationS: flagNumber(flags, 'duration', 60),
        intervalMs: flagNumber(flags, 'interval', 1000),
        meminfoEveryS: flagNumber(flags, 'meminfo-every', 10),
        thermalEveryS: flagNumber(flags, 'thermal-every', 15),
        scroll: flags.scroll === true,
        out: flagString(flags, 'out'),
        json,
      });
    }
    case undefined:
    case 'help':
    case '--help':
      console.log(HELP);
      return 0;
    default:
      console.error(`Unknown command "${command}".\n`);
      console.log(HELP);
      return 1;
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`perfsoak: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
