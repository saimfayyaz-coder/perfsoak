# Phase 0: can we trust the numbers?

Before building the runner and reports, prove on a real phone that each signal is stable and that collecting it
does not disturb the app.

## Setup

- Phone connected, USB debugging on, **unlocked**, Developer options → *Stay awake while charging* on.
- A **release** build of the app under test installed (debug builds are much slower and misleading).
  `perfsoak detect` shows which variant is installed and whether it is a debug build.

## Checks

| # | Check | How | Pass when |
|---|---|---|---|
| 1 | Collector cost | `perfsoak probe --package <id> --duration 60 --scroll` | `/proc` sample p95 well under the 1 s interval; meminfo p95 under ~1.5 s |
| 2 | meminfo disturbs frames? | Run 1 twice: `--meminfo-every 10` and `--meminfo-every 0` | Jank % within run-to-run noise |
| 3 | Repeatability | Run 1 five times, same screen, phone cooled | Jank % and p90 spread small enough to see a real 10–20% change |
| 4 | Memory signal | Idle on one screen for 5 min | RSS/PSS flat; a known leak shows a steady rise |
| 5 | gfxinfo on React Native | Probe an RN release build while scrolling a list | Frames counted; jank numbers move with visible stutter |
| 6 | gfxinfo on native | Same on a small native sample app | Frames counted |
| 7 | FrameTimeline | Perfetto trace with `gfx` during a scroll | Per-frame jank with causes readable for both apps |
| 8 | Maestro start-up gap | Time `maestro test` on a one-step flow | If several seconds: keep Maestro running between blocks, or send small batches |

## Results log

| Date | Device | App / build | Check | Result |
|---|---|---|---|---|
| 2027-01-01 | Pixel 6, Android 16 | com.android.settings | 1 (20 s) | `/proc` p50 141 ms, p95 187 ms; meminfo p50 560 ms, p95 1384 ms; thermal p50 104 ms. Frames 0: the phone was locked, so probe now refuses to run on a locked or sleeping screen. |
| 2027-01-01 | Pixel 6, Android 16 | test app (RN 0.87 release) | 1 + 5 (60 s, adb swipes) | 2138 frames, janky 0.28%, p50 6 ms, p90 7 ms, p99 12 ms. PSS 279 → 258 MB (Graphics 111 → 97 MB). CPU avg 41% of one core. `/proc` p50 149 ms, meminfo p50 263 ms. gfxinfo counts React Native frames: **pass**. |
| 2027-01-01 | Pixel 6 | test app | 2 (60 s, meminfo off) | 1475 frames, janky 0.2%, p90 12 ms. No visible effect from meminfo every 10 s: **pass**. Frame totals differ between runs (2138 vs 1475) because adb swipes are not repeatable input, so comparisons need Maestro-driven flows. |
| 2027-01-01 | Pixel 6 | Maestro 2.14.0 (native Windows) | 8 | One-swipe flow: 19.0 s, 16.9 s, 15.4 s per `maestro test` call (~11 s start-up before the first step, ~2.5 s after the last). **Too slow per block.** |

## Decision from check 8: batches with marker labels

- The runner sends a **batch of blocks as one Maestro flow**. Before each block it inserts
  `assertTrue: {condition: ${true}, label: "@@perfsoak start <block>#<n>"}`.
- Maestro's stdout is held back until the end when not attached to a terminal, so live timing cannot come from it.
  Instead the runner runs Maestro with `--debug-output` and reads `commands.json`: every step, including the
  marker labels, has a host-clock `timestamp` (epoch ms) and `duration`. Collector samples are stamped with epoch
  ms too, so each sample maps to the block running at that moment.
- On a failure Maestro stops the batch; the runner records it, recovers, and starts a new batch from the next
  block. Each recovery costs one Maestro start-up (~15 s), which is acceptable.
- Maestro's debug output also includes the phone's logcat for the batch (`logs/device-logcat.txt`), useful as crash evidence.
- The first step of a batch took ~2 s longer than later ones (warm-up): the first marker absorbs it, so no block is charged for it.
