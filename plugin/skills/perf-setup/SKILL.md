---
name: perf-setup
description: Prepare an Android app and a connected phone for perfsoak soak testing. Use when the user wants to performance-test, soak-test or profile an Android or React Native app on a real device with perfsoak, or asks to set perfsoak up in a project.
---

# perf-setup

Gets the machine, the phone and the app ready for perfsoak. Work step by step and stop to ask the user
whenever a step says so. **Never install, build, uninstall, wipe app data or change anything on the phone without
the user's yes.**

Run the CLI as `perfsoak <command>` from the app's project root (or pass `--project <dir>`). If the command is
missing, tell the user to install it from the repo (`npm install`, `npm run build`, `npm link`; see the README).
If the environment variable `PERFSOAK_BIN` is set, run `node "$PERFSOAK_BIN" <command>` instead. Add `--json` when you need to read the output.

## 1. Machine and phone

Run `perfsoak doctor --json`.

- `adb` missing: the user installs Android SDK platform-tools (comes with Android Studio).
- No device, or `unauthorized`: ask the user to connect the phone with USB debugging on and accept the prompt.
- Java missing: explain the options and ask which they want:
  1. the Java inside Android Studio (doctor finds it automatically if Android Studio is installed),
  2. a system-wide install with the command `doctor` prints.
- Maestro missing: explain that perfsoak downloads a pinned Maestro (about 350 MB) into `~/.perfsoak/tools`
  (checksum-checked, PATH untouched). On yes, run `perfsoak install maestro`.

## 2. The project and the build

Run `perfsoak detect --json`.

- Propose the **release** variant to test, its package name, the build command (prefer an existing
  `package.json` script) and the APK path. Example: "Test stageRelease (`com.example.stage`), build with
  `npm run build:android:stage`, APK at `android/app/build/outputs/apk/stage/release/app-stage-release.apk`. OK?"
- If the installed copy of that package is a **debug** build, say so: debug numbers are much worse than release.
- On yes, save it: `perfsoak init --package <id> --variant <name> --build-command "<cmd>" --apk <path> --auth <mode>`.
  This creates `.perfsoak/` with a `.gitignore` (secrets.env, runs/, inspect/ are never committed).
- Building (`perfsoak build`) and installing (`perfsoak install app`) only on the user's yes. If install reports a
  different signing key, explain that it needs `--allow-uninstall`, which **deletes the app's data on the phone**,
  and ask before using it.
- No source code (an installed or store app): skip building; ask for the package name (`adb shell pm list packages`).
- Flutter: frame stats are not supported yet; memory, CPU, crashes and ANRs still work. Say so.

## 3. Login, guest, or neither

Find out while mapping (perf-map) or from the code:

- **Login screen found** → auth mode `login`. Ask the user for a **test account** (not their personal one).
  Prefer that they type it into `.perfsoak/secrets.env` themselves:
  ```
  PERFSOAK_USERNAME=...
  PERFSOAK_PASSWORD=...
  ```
  If they paste credentials in chat instead, write them to that file and never repeat them. Flows read them as
  `${MAESTRO_PERFSOAK_USERNAME}` / `${MAESTRO_PERFSOAK_PASSWORD}`; perfsoak passes them to Maestro through the
  environment and redacts them from Maestro's debug output.
  Set `auth.loginScreen` in config.json to a selector only visible on the login screen, e.g.
  `{"id": "login-identifier-input"}`, so perfsoak can log in again if a session expires mid-run.
- **Login needs a code, 2FA or captcha** → set `auth.manualLogin: true`. The user logs in by hand once; runs then
  keep that session instead of starting clean.
- **"Continue as guest" / "Skip"** → ask: test as guest, logged in, or both? Guest needs `auth.mode: "guest"`
  and a `setup/guest.yaml` flow. Both = two separate runs; compare only runs in the same mode.
- Every run starts clean by default (app data wiped, fresh login). `--keep-session` skips that.

## 4. The phone

Run `perfsoak device --json --package <id>` and show a one-line summary (model, chip, RAM, Android, refresh rate,
battery, app version and build type). The screen must be on and unlocked before any run. perfsoak keeps it awake
during runs and restores the setting afterwards. Never try to unlock a phone with a PIN or pattern.

Next: map the app with **perf-map**.
