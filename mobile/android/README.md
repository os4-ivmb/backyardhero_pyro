# Backyard Hero for Android

Open **Shows** before connecting a hub to import a host export, download a cloud copy, or review a plan. On the host, choose **Console → Export to app** and transfer the `.byh.json` file. A cloud download requires internet access and a build configured for the cloud builder. Saved shows can be reviewed offline.

## Helper sessions

With cloud support configured, open **Shows → Loadout → Create helper session**. Sign in with your Contributor Hub account, set a password, maximum number of helpers and timeout in hours, then start the session. Show the QR code or copy the link and give helpers the password separately. Helpers can use a phone browser without installing the app.

The phone shares a snapshot of the checklist and its current progress. The person icon shows connected helpers. Reopen the QR code to invite more people. Use the refresh icon to download everyone’s current checks before the session ends. Later edits made on the phone stay local. The close icon ends access for all helpers. See [helper sessions and cloud hosting](../../host/byh_app/backyardhero/README.md#helper-sessions) for limits and deployment details.

## Mobile audit

The Android app connects directly to the dongle. This comparison uses the host Console, Loadout, Receivers, Manual Fire and diagnostics views in this repository.

| Workflow | Android support | Boundary |
| --- | --- | --- |
| Prepare shows | Search local shows by name, ID or receiver. Review a cue sheet by time, sequence step or receiver. Confirm before replacing a file with the same ID. | The library is local. Cloud access downloads copies. File imports are limited to 8,388,608 characters. |
| Review loadout | Open **Shows → Loadout** for inventory, shell kits, rack diagrams and receiver checklists. Check quantities by row. Tap a rack position for details. Double-tap a cell or cue to check or undo. Check the connection under each run. | Progress is saved on this device for this copy of the plan. Importing a replacement starts fresh. Checks do not change the schedule or report hardware status. Print from the host. |
| Monitor a show | The console shows the countdown, schedule position, next cue or step, receiver checks and reported playback state. Active stop or cancel controls stay visible while scrolling the console. | Schedule progress is calculated from time. Individual cue delivery is unverified. Playback flags depend on firmware. Unload before choosing another show. |
| Check receivers | Search by ID or label, filter devices needing review, and inspect assigned outputs on paged board maps. A 433 MHz zone is transmit-only. | The app distinguishes absent, stale and open readings. The native freshness window is eight seconds. Initial readings may include dongle defaults. |
| Manual controls | The selected receiver stays fixed as devices appear. The existing manual grid and switch requirements remain in place. A base with no real switches (omni v60 with an end cap) gets on-screen Arm, Show start and Manual fire switches here and on the console. | A sent command indicates transport acceptance only. |
| Troubleshoot | Settings includes link health, switch state, Wi-Fi configuration and a searchable console. Scroll or pause to freeze the view. Copy uses the filtered snapshot. | History is in memory and limited to 300 lines of up to 2,048 characters. The app redacts Wi-Fi configuration commands. Review logs before sharing. |

**Connection options.** Use USB or join the hub from Android Wi-Fi settings. In-app scanning is optional. Android requires precise location for the scan APIs, including on Android 13 and newer. The app requests scan permissions when you select **Allow scanning**. See [Android Wi-Fi permissions](https://developer.android.com/develop/connectivity/wifi/wifi-permissions).

**Compatibility.** The host still writes `byh-app-show` version 1. New exports include optional `loadout` inventory, kit and rack data, planned receiver counts and cue details. Cloud downloads resolve rack and inventory data for offline review. Older files still support cue-based picking and receiver checks. Re-export or download again to get full rack details. Full authoring, simulation, soundtrack playback and firmware maintenance remain host workflows.

## Performance and verification

The app indexes cue groups per show, publishes one receiver snapshot for each full status tick and samples diagnostic displays twice a second. The session processes incoming messages independently of the display clock. Library changes write one file and update the in-memory list. The console copies history only while a viewer is subscribed. Release builds use R8 and resource shrinking.

Run from this directory with Gradle 8.9, a compatible JDK such as 17 or 21, and Android SDK 35. Android Studio can also open this directory. The repository contains wrapper properties but no wrapper launcher.

```sh
gradle :app:test :app:lintDebug :app:assembleDebug :app:assembleRelease
```

Run the host export contract tests from `host/byh_app/backyardhero` with `node --test tests/export-app-show.test.mjs tests/loadout.test.mjs`.

The Android tests cover file round trips, a large indexed show, receiver checks, sequences, logs and simulated phone interactions. They run without a physical hub. A hardware review still needs representative phones, a non-actuating test setup and an isolated test account for cloud actions. Check permission denial and recovery, USB reconnects, telemetry freshness, app backgrounding and sustained scrolling under load. Local JVM timing and package size cannot establish on-device frame pacing or battery usage.

Design references included [COBRA Show Operator’s device list and filters](https://help.cobrafiringsystems.com/hc/en-us/articles/37276720301595-Managing-Devices-in-COBRA-Show-Operator-with-Device-List), [IGNITE’s phone and designer workflow](https://help.ignitefiringsystems.com/hc/en-us/articles/46272711269275-Why-Aren-t-My-Show-Changes-Syncing-to-My-Smartphone) and [Android’s Compose performance guidance](https://developer.android.com/develop/ui/compose/performance/bestpractices).
