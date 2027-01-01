---
name: perf-journey
description: Write perfsoak journeys (.perfsoak/journeys/*.yaml): scripted user sessions, random weighted walks, or a mix. Use when the user wants a specific usage pattern tested, a repeatable session for comparing builds, or a long random soak.
---

# perf-journey

A journey says which blocks run, in what order, for how long. perfsoak runs it without Claude.

## Kinds

**scripted**: the same steps every time. Best for comparing two builds (perf-compare).

```yaml
name: daily-user
kind: scripted
loop: true              # repeat until --duration is up
steps:
  - feed.scroll: { COUNT: 8 }   # block with params
  - dwell: 5                    # stay still 5 s
  - feed.comments               # block without params
  - tab.profile
```

**random**: a seeded weighted walk over screens.json (heavy/busy scores, action weights, exits).

```yaml
name: soak
kind: random
homeEvery: 8           # go home every 8 visits, like a real user returning to the main tab
exclude: [chat]        # screens to never visit
weights: { search: 0.2 } # override a screen's busy score
```

**mixed**: scripted steps first (a warm-up or a fixed path), then random.

```yaml
name: warm-then-random
kind: mixed
steps: [feed.scroll: { COUNT: 20 }, tab.profile, tab.feed]
```

## Rules

- Only use blocks that exist and are verified (`perfsoak verify`). Each step must start on the screen the block
  expects; use exits (`tab.x`, `post.back`) or `nav.home` to move.
- Data-changing blocks run only when `allowDataChanges` is true in config.json. Ask the user before enabling it
  and point them at a test account.
- Realistic beats fast: add dwells where people read or watch. A loop of nothing but flings is a benchmark,
  not a soak.
- Turn the user's words into steps: "open feed, scroll 10 posts, open chat, back, profile, back to feed, pull to
  refresh, back to top" becomes a scripted journey with those blocks.
- The random seed is saved with each run; `--seed <n>` repeats a random session exactly.

Tell the user how to run it: `perfsoak run --journey <name> --duration 30` (see **perf-soak**).
