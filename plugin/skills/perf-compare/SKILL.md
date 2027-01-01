---
name: perf-compare
description: Compare two perfsoak runs (before/after a change, two builds, normal vs weak mode) and say what really changed. Use when the user asks whether a change made performance better or worse, or to compare two perfsoak runs.
---

# perf-compare

```
perfsoak compare <runA> <runB> --json
```

B is compared with A. Run ids are the folder names in `.perfsoak/runs/`.

## Fair comparison

perfsoak warns when the runs differ in phone, package, app version, build type, auth mode, clean/keep-session,
weak mode or seed. Only the thing you meant to change should differ.

For a good before/after:
1. Same journey, preferably scripted (`daily-user`) or random with the same `--seed`.
2. Same duration, same phone, charging, similar temperature (let a hot phone cool first).
3. Two or more runs each side when the difference is small: frame numbers vary by a few percent between runs.

## Reading it

- Per screen: janky %, p95, CPU, memory per visit, B minus A.
- Treat differences under ~10% (or under 1 point of jank %) as noise unless they repeat.
- Memory verdict changes (steady to leak suspected) and new crashes matter more than small frame changes.

Give the user a short verdict: better / worse / same, on which screens, how sure, and what to run next if unsure.
