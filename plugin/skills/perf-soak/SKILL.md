---
name: perf-soak
description: Run a perfsoak soak test on the connected Android phone and explain the result. Use when the user wants to soak-test, run a long session, check for memory leaks, jank or crashes over time, or simulate a weak phone.
---

# perf-soak

## Before the run

- `perfsoak doctor` must be ready, screens mapped and blocks verified (perf-setup, perf-map).
- The phone's screen is on and unlocked, plugged in if the run is long. Battery below 15% stops a run.
- Login apps: a clean run (default) wipes app data and logs in with `.perfsoak/secrets.env`. If that file is
  empty, ask the user to fill it in or use `--keep-session` (keeps the logged-in session; less repeatable).
- Check the installed app is the release build you mean to test (`perfsoak device --package <id>`).

## Run

```
perfsoak run --journey soak --duration 30
```

| Option | When |
|---|---|
| `--duration <min>` | 10 to 15 for a quick check, 30 to 60 for leaks (leak verdicts need 6+ minutes of one app process; the first 2 are warm-up) |
| `--seed <n>` | repeat a random session exactly |
| `--keep-session` | no wipe, no login |
| `--weak` | weak-phone mode: Don't keep activities, 60 Hz, memory-pressure signals every minute. Settings are restored afterwards |
| `--cold-starts <n>` | cold start measurements first (default 3, 0 to skip) |

Long runs: start it in the background and tell the user it is running. Ctrl+C stops cleanly (settings restored,
report written).

## Phone settings

During a run perfsoak keeps the screen awake and turns the autofill service off (password-manager sheets
cover login fields and swallow typed text). `--weak` also changes the settings above. Everything is restored
when the run ends, fails or is stopped with Ctrl+C; `run.json` lists what was changed.

## What the runner does on problems

- A failed step: evidence saved (screenshot, hierarchy, logcat), the app is brought back home, the run goes on.
  A block that fails 3 times is quarantined for the rest of the run.
- Crash or ANR: recorded as an **app** problem with trace, the app is relaunched, the run goes on.
- Stops early on: 20 failures, repeated failed recoveries, severe thermal status, low battery, lost phone.

## After

Open `report.html` in the run folder (printed at the end) and use **perf-report** to explain it. Tell the user
the headline in 3 to 5 lines: crashes/ANRs, worst screens, memory verdict, anything the test (not the app)
got wrong.
