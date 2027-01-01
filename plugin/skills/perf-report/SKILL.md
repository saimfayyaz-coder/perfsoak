---
name: perf-report
description: Read a perfsoak run (results.json, failures.json, report.html) and explain the findings with their likely causes in the app's code. Use after a perfsoak run, or when the user asks what a perfsoak report means or why a screen janks or leaks.
---

# perf-report

Read `.perfsoak/runs/<id>/results.json` (numbers) and `failures.json` (problems). Rebuild with
`perfsoak report --run <id>` if the report is missing or perfsoak was updated.

## Order of importance

1. **App problems**: crashes and ANRs first (with their stack traces), then steps where the app misbehaved.
2. **Memory**: one verdict per app process (a crash or relaunch starts a new one). The first 2 minutes are
   warm-up (caches filling) and are reported but not judged. `leakSuspected` = after warm-up, memory (PSS)
   rose about 1 MB/min or more and its lowest point rose 15+ MB. Otherwise steady. Processes shorter than
   6 minutes can't be judged. `partsGrowthMb` says where growth is: **native heap** (React Native: the
   Hermes JS heap, native image caches, native modules), **Java heap** (listeners, singletons, leaked
   fragments), **graphics** (bitmaps, textures). A mild flag (1 to 2 MB/min) needs a longer run to confirm.
   Growing Views/Activities counts point to leaked screens or listeners.
3. **Jank by screen**: janky frames %, p95/p99 frame time. Judge against the refresh rate: at 90 Hz a frame has
   11 ms; at 60 Hz 16.7 ms. Under ~1% janky is good, 1 to 5% noticeable, over 5% bad.
4. **CPU** per screen, **memory per visit** (RSS delta while on the screen), cold start.
5. **Test problems** (blocks that failed because of the test, not the app) and **device problems**: fix the
   blocks with perf-map; don't report them as app bugs.

## Explain causes

For the worst screens, open their code and name likely causes: list items re-rendering (missing memo,
unstable keys or props), images decoded at full size, work on the JS thread during scroll, effects without
cleanup (listeners, timers, sockets), caches without limits. Say what to check and how (React DevTools
profiler, Android Studio memory profiler, Perfetto), and keep guesses marked as guesses.

## Rules

- Debug builds are much slower: say so if the report shows a debug build.
- One run is one sample. Before claiming a regression, compare runs of the same journey and seed (perf-compare).
- Don't publish numbers about apps that aren't the user's.
