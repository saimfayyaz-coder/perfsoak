---
name: perf-hotspots
description: Score an app's screens for perfsoak by how heavy they are to render and how much time real users spend on them, so soak runs spend their time where problems show up. Use after perf-map, or when the user asks which screens to focus performance testing on.
---

# perf-hotspots

Fills `heavy` and `busy` (each `{ "score": 0..1, "reasons": [...] }`) for every screen in `.perfsoak/screens.json`.
Random journeys use them: busy screens get more visits, longer dwell and more exits into them; heavy screens get
more actions per visit. The report sorts screens by these too.

## heavy: how much work the screen does

Look at the code and at `perfsoak inspect` on the screen. Raise the score for:

- Long or infinite lists (`FlatList`, `FlashList`, `RecyclerView`, `LazyColumn`), especially with images or video
- Many images per screen, image grids, carousels, autoplay video
- Large view counts (inspect prints the view count; over ~400 is a lot)
- Animations, gestures, blur, shadows, maps, charts, webviews
- Realtime updates (sockets, timers, polling), big local state, heavy markdown/rich text

## busy: how much time users spend there

- Home/feed, chat threads and search are usually the busiest; settings and about pages the least.
- Ask the user if they know (analytics, "most users live in X"). Their answer beats your guess.
- Screens you reach only by deep links or rare flows stay low.

## Optional: measure

`perfsoak tour --seconds 10` visits every screen once with one action and a dwell, then prints frames, jank and
memory per screen. Use it to correct your scores: a screen that janks or grows memory deserves a higher heavy.

## Output

Write the scores with short reasons, e.g.

```json
{ "id": "feed",
  "heavy": { "score": 0.9, "reasons": ["FlashList of image posts", "Autoplay video"] },
  "busy":  { "score": 1,   "reasons": ["Home tab, first screen"] } }
```

Then tell the user the top 3 screens and why, and suggest **perf-journey** or a run with **perf-soak**.
