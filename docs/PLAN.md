# perfsoak plan

A local developer tool that soak-tests Android apps on a real phone. Claude prepares everything
(setup, test flows, journeys, finding heavy screens). perfsoak runs the tests without Claude and
writes a local HTML report. Claude explains the results when asked.

- Supports: native Android (Views/Compose) and React Native. Later: Flutter.
- Not in v1: iOS (needs a Mac), CI gates, cloud device farms.
- Stack: Node/TypeScript (`npx perfsoak`), Maestro, adb. Local HTML report only.

## What developers get

| Deliverable | What it is |
|---|---|
| Automatic setup | Reads the project's build scripts and flavors, builds or takes the APK, installs, launches, checks the phone |
| Claude-written flows | Small action blocks plus a screen map, each verified on the phone |
| Heavy and busy screens | Ranks screens by how heavy they are and how much users use them; testing focuses there |
| Journeys | Scripted, random from a seed (replayable), or mixed |
| Soak run | Long unattended run: memory, CPU, frames, temperature, crashes, ANRs |
| Per-screen scorecard | Jank %, p90/p99 frame time, memory added per visit, average CPU |
| Session health | Memory over time with leak detection, crash-free %, ANRs, cold start |
| Failure report | Test problems and app problems kept separate, with evidence and a replay command |
| Device details | Full phone and app profile in every result |
| Comparison | Per-screen differences between runs; warns when phone, app version or mode differ |
| Weak-phone mode | Memory-pressure signals, Don't keep activities, 60 Hz |

## Skills (Claude)

| Skill | Job |
|---|---|
| `perf-setup` | `doctor`, `detect` (reuse the project's build scripts, confirm once, save `config.json`), install and launch, device profile, login and guest handling |
| `perf-map` | Draft flows from code if available, explore the live app, write action blocks, pop-up handlers and `screens.json`, verify every block |
| `perf-hotspots` | Rank screens by heavy (code + view hierarchy + a quick check) and busy (first tab, repeat visits, optional analytics, your opinion); set journey weights |
| `perf-journey` | Scripted journeys, or weights for random ones |
| `perf-testids` | Suggest stable selectors (own apps only, asks before changing code) |
| `perf-soak` | Check readiness, start the run, summarise it |
| `perf-report` | Rank problems, explain crashes and ANRs, point to code, suggest the next profiling tool |
| `perf-compare` | Compare two runs |

## Flows and journeys

- Blocks: small separate Maestro flows (`feed.scroll`, `feed.refresh`, `feed.scrollTop`, `chat.open`, `nav.back`),
  taking settings such as `COUNT=10`.
- The runner (perfsoak, not Maestro) decides the order of blocks. Phase 0 measured ~15 s per `maestro test`
  call, so the runner sends **batches** of blocks as one flow, with a marker label before each block, and reads
  each step's time from Maestro's `commands.json`. A failure only affects that block: the runner recovers and
  starts the next batch from the following block. Details in [phase-0.md](phase-0.md).
- `screens.json`: which screen leads where, guest-OK or login-only, heavy and busy scores.
- Random journeys walk the screen map by weight with random dwell and scroll counts. The seed is saved, so
  `--seed N` replays the same session.
- Safety: return to a known screen regularly; actions that change data (posting, sending) are off unless allowed.

## Login and guest mode

- Default: every run starts clean (app data wiped), then logs in with stored credentials or enters guest mode.
- Credentials are asked for once, when Claude first finds a login screen, stored in git-ignored
  `.perfsoak/secrets.env`, passed to Maestro as variables, never written to flows or reports.
- Logins with text or email codes, two-factor checks or captcha: the user logs in by hand and the run keeps that session (`--keep-session`).
- Guest access is detected; the user picks guest, logged in, or both. Guest journeys use guest-OK screens only;
  a login wall is expected, not a failure. Runs are only compared within the same mode.

## Heavy and busy screens

- Heavy: lists, image and video counts, animations, nested lists, data loaded on mount (from code), number of
  views and scrollable areas (live app), plus a 10 s quick check per screen.
- Busy: first screen and first tab, screens users return to, optional analytics (asks first), the user's own view.
- Heavy + busy → highest weight, long dwell, deep scrolls and flings, many repeats. Heavy + rare → a few stress
  visits. Light + busy → frequent short visits. Light + rare → smoke test once.

## Failures

- Detected: step failures, crashes, ANRs, stuck screens, unexpected pop-ups, getting logged out, phone problems
  (disconnected, screen off or locked, low battery, overheating).
- Evidence: screenshot, view hierarchy, logcat tail, crash or ANR trace from `dumpsys dropbox`, memory and CPU,
  journey position.
- Classified: test problem (the flow needs fixing) versus app problem (a real bug).
- Recovery: close the pop-up or press Back, reset to a known screen, relaunch and log in again, set aside a
  block that fails 3 times.
- Stop rules: phone lost, crash loop at startup, too many failures, overheating. The report is still written.
- Honest numbers: memory charts split by app lifetime, restarts after a crash marked, samples around failures
  left out of scores. `perfsoak replay --seed N --until STEP`.

## Installing what it needs

`perfsoak doctor` checks and explains; nothing is installed without asking.

- Java 17+: use the existing one (JAVA_HOME, PATH, Android Studio's bundled `jbr`). Otherwise offer a portable
  Java in `~/.perfsoak/tools/java` (no admin rights, used only by Maestro), or the OS's install command.
- Maestro: a pinned version downloaded into `~/.perfsoak/tools/maestro/<version>`, checksum-verified, called by
  full path (PATH untouched). A compatible Maestro already installed is used instead.

## Repo layout

- This repo (public): the CLI, the Claude plugin (`plugin/`), the marketplace (`.claude-plugin/`), example apps, docs.
- Apps under test keep their own `.perfsoak/` folder: `config.json`, `secrets.env` (git-ignored), `screens.json`,
  `soak.yaml`, `flows/`, `journeys/`, `runs/<date>/`.

## Phases

| Phase | Outcome |
|---|---|
| 0. Check | gfxinfo, FrameTimeline and meminfo hold up on an RN release build and a native sample; collector cost and Maestro start-up gap measured. See [phase-0.md](phase-0.md) |
| 1. Core | `detect`, `device`, setup, login and guest handling, runner, collectors, failure detection and recovery, `results.json` |
| 2. Claude writes the tests | `perf-setup`, `perf-map` (also writes and repairs single blocks), pop-up handlers, `screens.json` |
| 2.5 Hotspots + journeys | `perf-hotspots`, `perf-journey`, seeded random journeys |
| 3. Report | HTML scorecard led by heavy + busy screens, memory charts with leak detection, failure sections, replay, `perf-report` |
| 4. Compare + weak-phone mode | `perf-compare`, memory-pressure and Don't-keep-activities runs |
| 5. React Native add-on + release | JS FPS and Hermes for the worst screen, docs, example reports, open-source release |

## Status (2027-01-01)

Tested on a Pixel 6 (Android 16, 90 Hz) with a React Native 0.87 release build.

- **Phase 0**: checks 1, 2, 5, 8 pass; batching design decided. Still open: 3 (repeatability of two
  identical Maestro-driven runs), 4 (idle memory), 6 (native sample app), 7 (Perfetto FrameTimeline), a run on a low-end phone.
- **Phase 1 (core)**: done. `init`, `build`, `install app`, settings changes restored on exit and Ctrl+C,
  batch runner with markers, independent collectors, failure classes (app/test/device) with evidence and replay
  commands, recovery, quarantine, stop rules, `results.json`.
- **Phase 2 (Claude writes tests)**: skills written (`perf-setup`, `perf-map`); `inspect`, `verify` done.
  The test app (a React Native social app) has 18 blocks, all verified.
- **Phase 2.5**: `perf-hotspots`, `perf-journey` written; scripted, random and mixed journeys; `tour` (tested: all 5
  screens visited).
- **Phase 3 (report)**: self-contained HTML report (light/dark, hover, tables), leak check per process with a
  2-minute warm-up excluded, `perf-report` written. First 7-minute random soak: 36/36 steps, 1.2% janky,
  memory steady after warm-up.
- **Phase 4**: `compare`, `--weak` and `perf-compare` done. Weak run tested: 60 Hz cap, Don't keep activities and
  trim-memory applied, all settings restored; the jank budget follows the capped refresh rate.
- **Tested on the phone**: random soak, scripted `daily-user` loop, `replay --until`, `report` re-render,
  `compare`, and a forced crash (`am crash`): detected, trace and evidence saved, app relaunched, run continued.
- **Clean run with login** tested: app data wiped, logged in with the test account from `secrets.env`, 24/24
  steps; no credentials in any run file. Autofill is switched off during runs (Google Password Manager's sheet
  swallowed typed text) and restored afterwards.
- **ANR**: detection and trace tested on a real ANR (debug app frozen with `run-as kill -STOP`): the event is
  read with its reason and the dropbox report for that process is saved. The recovery path is shared with crashes.
- **30-minute clean soak**: 168/168 steps, 1.0% janky, no crashes; flagged mild native-heap growth
  (+1.6 MB/min, +24 MB native heap after warm-up). The verdict now names which memory part grew.
- **Not tested**: guest mode (the test app has no guest access), a low-end phone (user's choice).
- **Known issue**: once, per-app readings (proc, gfxinfo, meminfo) stalled for ~40 s while Maestro ran; not
  reproduced. Readings now time out quickly, gaps are saved and the charts leave them blank.
- **Phase 5**: not started (JS FPS / Hermes add-on, example reports, npm publish).
