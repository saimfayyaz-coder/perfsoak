# perfsoak

Find the performance problems your users hit after 20 minutes in your app, not the ones you see in 20 seconds.

perfsoak uses your Android app on a real phone for as long as you want (scrolling, switching tabs, opening
posts, coming back) and tells you, screen by screen:

- **Which screens stutter**: janky frames and slowest frames per screen.
- **Whether memory keeps growing**: a leak check over the whole session, and which part grew.
- **What broke**: crashes and ANRs with stack traces, screenshots and a command to replay the exact moment.
- **Cold start time**, CPU per screen and phone temperature.

Everything ends up in one HTML report on your machine. Nothing is uploaded.

Claude (through the included plugin) writes the test flows for your app. After that, perfsoak runs on its own:
no Claude and no internet needed.

## Works with

- Android apps: React Native and native (Views, Compose). Flutter later.
- A real Android phone over USB. An older phone shows problems sooner, and `--weak` makes a good phone
  behave like a weaker one.
- Windows, macOS and Linux.

## You need

- Node 22.18 or newer
- adb (comes with Android Studio)
- Java 17 or newer (the one inside Android Studio works; perfsoak finds it)
- Maestro: `perfsoak install maestro` downloads it for you into `~/.perfsoak/tools`

## Set up

perfsoak is not on npm yet, so install it from this repo:

```bash
git clone https://github.com/saimfayyaz-coder/perfsoak.git
cd perfsoak
npm install
npm run build
npm link          # makes the `perfsoak` command available everywhere
perfsoak doctor   # checks adb, Java, Maestro and your phone
```

Then add the Claude plugin in Claude Code:

```
/plugin marketplace add saimfayyaz-coder/perfsoak
/plugin install perfsoak@perfsoak
```

Open your app's project in Claude Code and say **"set up perfsoak for this app"**. Claude finds your release
build, maps your screens, writes small test flows and checks each one on the phone. If your app has a login, it
asks for a test account, which is stored only in `.perfsoak/secrets.env` (git-ignored).

## Run

From your app's folder:

```bash
perfsoak run --journey soak --duration 30
```

The report path is printed at the end. Useful options:

| Option | What it does |
|---|---|
| `--duration 30` | How long to run, in minutes. 30+ for leak checks |
| `--weak` | Makes the phone act weaker (60 Hz, activities not kept, memory pressure). Settings are restored afterwards |
| `--seed 123` | Repeats the exact same random session |
| `--keep-session` | Skips wiping the app and logging in again |

Other commands:

```bash
perfsoak compare <runA> <runB>        # did my change make it better or worse?
perfsoak replay --run <id> --until 12 # go back to the moment something broke
perfsoak tour                         # quick check: every screen once
perfsoak report                       # rebuild the newest report
```

## What a run looks like

A 30-minute run on a Pixel 6 with a React Native app: 168 steps across 5 screens, 30,789 frames measured,
1.0% janky, no crashes, and a flag for slow native-memory growth after the first two minutes. That last one
is the kind of thing a short manual test never shows.

## How it works

Your app's `.perfsoak/` folder holds small Maestro flows ("scroll the feed", "open a post", "go back"), a map of
your screens, and journeys that chain them. perfsoak runs the flows in batches while sampling the app through
adb (frames, memory, CPU, temperature) and lines every sample up with the screen it came from. When something
fails, it saves the evidence, brings the app back to the home screen and keeps going.

Status and plans: [docs/PLAN.md](docs/PLAN.md).

## License

MIT
