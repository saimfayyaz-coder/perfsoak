---
name: perf-testids
description: Suggest and add stable test ids (React Native testID, Android resource ids, Compose testTag) to an app's source so perfsoak blocks stop relying on text or coordinates. Use when perf-map finds screens without ids, or blocks break because of text or layout changes.
---

# perf-testids

Blocks that tap text ("Follow", "Send") or coordinates break when copy, language or layout change. Ids are stable.

1. From `perfsoak inspect` and the failing blocks, list the elements a block needs: tabs, list containers, the
   first list item, buttons, inputs, sheets, screens' root views.
2. Propose names in the app's existing style (look for current `testID`s first), e.g. `tab-profile`,
   `feed-list`, `post-card-0`, `comments-sheet`. Show the list to the user.
3. **Only after the user says yes**, add them:
   - React Native: `testID="feed-list"` (shows as the resource id; select with `id:`). For list items,
     `testID={\`post-card-${index}\`}`. For components that don't forward props, pass it to the inner native view.
   - Android views: `android:id="@+id/feed_list"`.
   - Compose: `Modifier.testTag("feed-list")` and `semantics { testTagsAsResourceId = true }` on the root.
4. The ids exist only after a new build is installed (`perfsoak build`, `perfsoak install app`, with the user's yes).
   Then update the blocks to use them and run `perfsoak verify`.

Don't change behaviour or visuals while adding ids, and follow the project's own commit rules (don't commit
unless asked).
