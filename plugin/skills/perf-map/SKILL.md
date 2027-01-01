---
name: perf-map
description: Explore an Android app on a connected phone and write perfsoak test blocks (small Maestro flows), a login or guest flow, pop-up handlers and the screen map (.perfsoak/screens.json), verifying every block on the phone. Use after perf-setup, when the user wants perfsoak to cover their app's screens, or when screens.json is missing or out of date.
---

# perf-map

You write the tests; perfsoak runs them later without you. Every block must be **verified on the phone** before
you call it done.

## What to produce (all under `.perfsoak/`)

| File | Purpose |
|---|---|
| `blocks/<name>.yaml` | One small action: `feed.scroll`, `tab.profile`, `post.back`. Names: `<screen>.<action>` or `tab.<screen>` |
| `setup/login.yaml` / `setup/guest.yaml` | Log in or enter guest mode, starting from a freshly launched app |
| `setup/*.yaml` | Shared helpers used by several blocks (e.g. closing a sheet). Not blocks |
| `setup/interrupts.yaml` (optional) | Dismisses pop-ups (rate us, updates). Set `interruptsFlow` in config.json |
| `screens.json` | Screens, their actions and exits, heavy/busy scores (perf-hotspots fills the scores) |
| `config.json` → `home` | `{"screen": "feed", "block": "nav.home"}`: the first screen, and a block that returns there from anywhere |

## 1. Learn the app

- **Source code available**: read navigation (React Navigation stacks/tabs, Android activities/fragments,
  Compose NavHost), test id constants (`testID`, `resource-id`, `Modifier.testTag`), and the login flow
  (is there an OTP step?). Draft the screen list from this.
- **Live app**: `perfsoak inspect --package <id> --json` lists ids, tappable items, lists and view counts for the
  current screen. Add `--screenshot` and read the PNG when the layout matters. Navigate with
  `adb shell input tap X Y` using `bounds` from inspect, then inspect again.
- React Native `testID` shows up as the resource id: select it with `id:`.

## 2. Write blocks

Header and conventions (every block):

```yaml
appId: ${MAESTRO_APP_ID}
---
# One line: what it does.
- tapOn:
    id: "tab-profile"
- extendedWaitUntil:          # always prove you arrived
    visible:
      id: "profile-posts-grid"
    timeout: 15000
```

- **Start and end on a known screen.** Actions end where they started; exits end on the target screen and
  assert it.
- **Parameters**: `${COUNT || 5}` (the journey passes `COUNT`).
- **Prefer ids** over text; use `index: 0` when several match. Text works for content descriptions too.
- **Plain wait** (Maestro has no sleep): `extendedWaitUntil: {visible: {id: "__perfsoak_dwell__"}, timeout: 2000, optional: true}`.
- **Overlays (sheets, modals)**: elements underneath stay "visible" in the view tree, so after closing an overlay
  assert the overlay is gone (`notVisible` on its own id), not that the screen below is visible.
- **Check what Back really does** before using `back`: some sheets ignore it and the screen underneath navigates
  or the app closes. If so, close the overlay another way (drag it down, tap the backdrop) in a shared helper.
- **`nav.home`** must work from every screen: close any overlay, press back while the tab bar is not visible
  (up to 3 times, with `runFlow: when: notVisible`), then tap the home tab and assert it.
- **Never change data** unless the user allows it: posting, liking, following, sending, deleting. Write such
  blocks only if useful, and mark them `"changesData": true` in screens.json. perfsoak skips them unless
  `allowDataChanges` is true in config.json.
- Avoid `hideKeyboard` (fails on many apps); tap the submit button if it is visible above the keyboard.
- Login flow: wait for the login screen, type `${MAESTRO_PERFSOAK_USERNAME}` and `${MAESTRO_PERFSOAK_PASSWORD}`,
  submit, assert the first screen. Never put real credentials in any flow.

## 3. screens.json

```json
{
  "home": "feed",
  "screens": [
    { "id": "feed", "name": "Feed", "guest": false, "dwellS": [8, 25],
      "actions": [{ "block": "feed.scroll", "params": { "COUNT": [3, 10] }, "weight": 4 }],
      "exits": [{ "to": "profile", "block": "tab.profile" }] }
  ],
  "blocks": { "feed.scroll": { "screen": "feed" }, "feed.like": { "screen": "feed", "changesData": true } },
  "unreachable": [{ "name": "Payments", "reason": "Needs a real card" }]
}
```

- `heavy`/`busy` are filled by perf-hotspots.
- `guest: false` for screens that need login. `unreachable` lists screens you could not or should not reach, with why.
- Every screen needs a way back: an exit or `nav.home`.

## 4. Verify

Run `perfsoak verify --json` (or `perfsoak verify <block> ...` for some). It runs each block from the home
screen and records `verified` dates in screens.json. For each failure, open the evidence (`screenshot.png`,
`hierarchy.xml`, Maestro's screenshot) and fix the block, then verify again. Repeat until every block passes.
Data-changing blocks are skipped unless allowed.

If a failure shows the **app** misbehaving (crash, ANR, a button doing the wrong thing), tell the user: that is a
finding, not just a test problem.

Then run **perf-hotspots** to score the screens.
