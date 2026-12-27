# Testing

The Android app has three test layers. The two Node services and the frame's shell scripts have their own tests (see "Other parts" below). Each check sits in the lowest layer that can see the defect. The rules are the same as in the author's other projects: a test pyramid, named patterns (Humble Object, Page Object, fake server), no fixed sleeps, no retries.

| Layer | Where | Runs on | What belongs here |
|---|---|---|---|
| Unit | `app/src/test` | plain JVM, about 4 s | Pure logic: timing, formatting, retry and backoff, display rules, night-mode times, wake debounce. A fake clock and a fake delay replace the real ones. |
| Integration | `app/src/androidTest` (every package except `e2e`) | emulator, about 10 s | Code that needs the Android runtime: SQLite, `org.json`, the control server on port 8099, the Immich, local photo, webcam and Open-Meteo clients against a MockWebServer. |
| UI (E2E) | `app/src/androidTest/.../e2e` | emulator, about 12 s | Only what a screen shows: the loading screen goes away, a photo is on screen, the clock, the weather widget (hidden until loaded, shown after a retry, hidden without coordinates), the live view button. One smoke per workflow. |

## Run

Use the emulator `Frame` (1080x1920, API 27, like the frame). **Never run the instrumented tests on the real frame.** Their setup deletes the app's settings and the app binds port 8099.

```
JAVA_HOME="<Android Studio>/jbr" scripts/run-all-tests.sh            # all layers
scripts/run-all-tests.sh unit                                         # one layer
scripts/run-all-tests.sh integration e2e
```

The script starts the emulator headless when none is attached, disconnects network ADB first, runs each layer and prints the time and the coverage of each layer and of all together. One class only: `./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=<class>`.

## How the layers are built

- **Humble Object.** Logic that was in `MainActivity` and `SlideshowRenderer` is in plain classes: `WeatherRefreshLoop` (retry after 1 minute, doubling, capped at the normal interval), `WeatherDisplayRules` (day hours, widget visible only with 3 forecast days), `PhotoSourceSync` (which photo source one sync uses: webcam-only, local, Immich, or none when the config is missing; Immich retries through `retryUpTo`), `NightModeTiming`, `WakeRefreshGate`, `Playlist` (rotation order: shuffle, keep the current slide on a list update, wrap and reshuffle), `VideoTiming.watchdogAction` (advance, preload or wait after each poll of the player). The activity and the renderer only call them. Tests give them a fake delay or a fixed shuffle, so no test waits.
- **Fake backend.** `e2e/FrameHarness.kt` has `FakeBackend`: one MockWebServer that answers the forecast, the marine forecast, the local photo API and the webcam routes of the video gate. The video test uses `androidTest/assets/e2e-clip.mp4` (1 s, 96x64, made with ffmpeg's `testsrc`). The app is pointed at it through `immich-secrets.json` (`weatherBaseUrl`, `weatherMarineBaseUrl`, `weatherRetryInitialSeconds`, `photoSource: local`). `FrameConfig` builds that file and `FrameState.reset()` clears every setting before a scenario.
- **Page Object.** `e2e/FramePage.kt` is the screen. Tests read `page.weatherWidgetShown`, never a view id.
- **Waiting.** `eventually(what) { condition }` polls with a deadline and returns as soon as the condition holds. There is no fixed sleep and no retry of a failed test.
- **Test ids.** The layout view ids are the test ids. Add an id to a view before you test it.

## Rules

- A check that logic can answer goes to the unit layer. Do not add an E2E test for a rule that a unit test can see: with the widget rule broken, no E2E test fails by design, and the unit test does.
- A new E2E test must fail when the feature breaks. Break the feature on purpose once and see the test fail.
- No test uses the real Immich, Open-Meteo or a real camera in a normal run. A live check is opt-in: see "Live checks".
- Do not write dates in code comments or docs of this public repo.

## Live checks

Run them after an Immich upgrade: they find a renamed field or column. Without their switch they skip (the Gradle run passes, but its XML report lists such a skip as a failure).

**App** (`AssetRepositoryLiveTest`, `AssetCacheSyncLiveTest`), on the emulator. `immich-secrets.json` needs `baseUrl` and `apiKey` of an Immich that has at least one photo. For an Immich on the PC, `baseUrl` uses the emulator's alias of its host (see "Set up Android Emulator networking"), not `localhost`.

```
adb push immich-secrets.json /data/local/tmp/immich-secrets.json
cd app && ./gradlew :app:connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.liveImmich=true \
  -Pandroid.testInstrumentationRunnerArguments.notPackage=dev.aoframe.e2e
adb shell rm /data/local/tmp/immich-secrets.json
```

This runs the integration layer with the live tests on.

The live tests keep their files and database apart from the app's own (`LiveImmich.kt`), so they leave the asset cache alone. Gradle still removes the app after a run, with all its data: use the emulator only.

**Video gate** (`pi-video-gate/immich-live.test.js`), on the Immich host: see `pi-video-gate/INSTALL.md`.

## Coverage

`scripts/run-all-tests.sh` collects JaCoCo data per layer (debug build) and `./gradlew :app:jacocoMergedReport` writes the merged report (`-Player=unit|integration|e2e` for one layer) to `app/build/reports/jacoco/jacocoMergedReport/`. Merged coverage is about 92 % of lines and 78 % of branches. The gaps that stay, and why, are in `.claude/coverage/notes.md` ("Good targets"). New logic should come with a unit test first.

The maintainer's coverage tool runs every part with one script, `.claude/coverage/measure.sh`, and fails a part under 85 % of lines or 75 % of branches. The pre-commit hook runs it for the staged parts when the tool is installed; a plain clone skips that step.

## Other parts

| Part | Tests | Run | What the fakes replace |
|---|---|---|---|
| `pi-video-gate/` | `gate-*.test.js`, `immich-live.test.js` (opt-in), `redact.test.js`, `frozen-stream.test.js` | `cd pi-video-gate && node --test` | `createGate(config, deps)` takes a fake `execFile` (ffmpeg, ffprobe, nice, docker), a fake `fetch` (Immich, the frame), a temp state folder and a fake clock. See `gate-fixture.js`. `gate-ffmpeg.test.js` passes the real `execFile` instead: see below. |
| `server/` | `test/*.test.js` | `cd server && node --test` | `createApp(config, deps)` runs in-process against a fake frame control server, a temp photo folder and a fake `transcode`. `test/transcode.test.js` runs the real `transcodeVideo`: see below. |
| `app/release.sh` (adb relay) | `scripts/test/release-relay.test.js` | `cd scripts && node --test test/` | The script runs in a temp copy with a fake `gradlew.bat` and APK; `adb`, `ssh` and `scp` are stub programs on PATH, and the stub `ssh` runs the remote command locally. Covers: direct adb, the switch to `ADB_SSH_HOST` when the frame does not answer, no relay set, and a relay that cannot reach the frame either. |
| `scripts/` (frame shell scripts) | `test/frame-scripts.test.js` | `cd scripts && node --test test/` | The scripts run under bash; `ping`, `dumpsys`, `settings`, `input`, `svc`, `su`, `sleep` and `date` are shell functions on a temp folder. `wifi-watchdog.sh` is sourced with `WATCHDOG_SOURCE_ONLY=1` and the test calls `check_once`. Bash is not the frame's mksh: the scripts use only POSIX sh plus `$(( 10#.. ))`, which both have. |

None of these tests runs docker or a real camera, or touches Immich or a frame.

Two files run the real ffmpeg and ffprobe on small `testsrc` clips, so that a wrong argument or a wrong parse fails: `pi-video-gate/gate-ffmpeg.test.js` (fps probe, normalization to 30 fps, the check for a complete MP4, webcam capture from a loopback stream, the frozen-stream check) and `server/test/transcode.test.js` (the upload transcode). They skip only when ffmpeg is not installed. On a system without `nice`, such as Windows, the gate test runs ffmpeg without it.

## Time and parallelism

Unit about 5 s, integration about 10 s, E2E about 18 s, about 40 s for all three with the emulator running. The `server` tests take about 1 s, the `pi-video-gate` tests about 15 s and the shell script tests about 10 s; they run in parallel (each test has its own temp folder and port). The layers run one after the other: the instrumented layers share one emulator and one app data folder and bind port 8099, so they cannot run in parallel. Unit tests have no shared state and run with Gradle's default parallelism. Starting the emulator cold adds about a minute.
