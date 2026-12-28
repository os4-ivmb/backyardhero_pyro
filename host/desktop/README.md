# host/desktop — Backyard Hero desktop bundle

A single, self-contained installer for the Backyard Hero host on
**macOS** and **Windows** (and Linux AppImage). No Docker, no system
Python, no WSL, no manual COM-port config — double-click to install,
launch, and the UI opens.

## What it is

An Electron app that supervises the same processes the Docker image runs,
but natively:

| Process | What | Port |
| --- | --- | --- |
| `app` | Next.js UI (standalone build, run on Electron's bundled Node) | 1776 |
| `ws` | `ws_server.py` websocket server | 8090 |
| `daemon` | `pc_daemon.py` firing daemon | — |
| `bridge` | `tcp_serial_bridge.py` + `flash_server` (direct USB serial) | 9000 |

The Electron main process (`src/main.js`) replaces `supervisord`: it spawns,
logs, and restarts these, and tears them down on quit.

### Where data lives

Mutable state goes in the per-user app-data dir (never the read-only app
bundle). The supervisor exports these to every child:

| Env var | macOS | Windows |
| --- | --- | --- |
| `BYH_DATA_DIR` | `~/Library/Application Support/Backyard Hero/data` | `%APPDATA%\Backyard Hero\data` |
| `BYH_CONFIG_DIR` | `…/Backyard Hero/config` | `…\Backyard Hero\config` |
| `BYH_RUN_DIR` | `…/Backyard Hero/run` | `…\Backyard Hero\run` |

So the SQLite DB is `…/data/backyardhero.db` and config is
`…/config/systemcfg.json` (seeded from the bundled default on first run).
These same env vars default to `/data`, `/config`, `/tmp` when unset, so the
**Docker image and Raspberry Pi deployment are unchanged**.

### Connect a local AI agent

In the main desktop window, open **Settings → AI agents**, turn on
**Allow agents to connect (MCP)** and choose **Connect an agent**. Choose
permissions and click **Connect**. Windows users can pair the Codex desktop
app without installing the CLI or opening PowerShell. Keep BYH open and
restart Codex. For an unfinished connection or an older Windows registration,
choose **Manage → Set up again**. The Windows client starts a bundled Python
launcher, which runs the stdio helper with Electron in Node mode.
BYH uses the CLI for Codex on other platforms and for Claude Code, and
adds itself to the settings files of Claude Desktop and Antigravity (Gemini). No separate Node.js
installation is needed. Other clients can use the local HTTP endpoint
`http://127.0.0.1:1776/api/mcp` with a generated bearer token.

Authentication is required by default. Turning it off grants any program on
the same computer access to all MCP tools without a key. See the
[MCP guide](../mcp/README.md) for setup, revocation, manual configuration
and local development.

### Serial auto-detection

On launch the app probes the bundled Python's `pyserial` for the dongle
(Espressif VID `0x303A` first, then common USB-serial chips) and exports
`SERIAL_PORT`. The daemon can still override it from the UI.

## Building an installer

Prereqs: Node 20+, plus a C toolchain for the one native module
(`better-sqlite3`) — Xcode CLT on macOS, MSVC Build Tools on Windows. The
build downloads its own Python; you do **not** need Python installed (a
Python 3.x is only used by `node-gyp`).

```bash
cd host/desktop
npm ci
npm run dist          # assemble resources + build installer for this OS
```

Outputs land in `host/desktop/dist/` (`.dmg` on macOS, `.exe` on Windows).

`npm run dist` runs two phases:

1. `scripts/build-resources.mjs` — builds the Next standalone app (rebuilding
   `better-sqlite3` for Electron's ABI), downloads
   [python-build-standalone](https://github.com/astral-sh/python-build-standalone),
   `pip install`s the Python requirements into it, removes the parts the app
   never uses (`scripts/slim-python.mjs`: tests, pip, Tk, C sources; every file
   slows the Windows installer), and copies the service sources + a default
   `systemcfg.json` into `resources/`.
2. `electron-builder` — packages `resources/` + the Electron glue into the
   platform installer.

### Build flags

| Env | Default | Effect |
| --- | --- | --- |
| `BYH_INCLUDE_AUDIO` | `1` | `0` omits the heavy `librosa`/`numpy`/`scipy`/`yt-dlp` firing-profile stack (smaller install; the "reprocess profile from YouTube" feature is then unavailable). |
| `BYH_PYTHON_VERSION` / `BYH_PYTHON_BUILD_TAG` | pinned | Pick a different embedded CPython release. |
| `BYH_PYTHON_URL` | — | Fully override the python-build-standalone tarball URL. |
| `BYH_TARGET_ARCH` | this machine's | macOS only: `arm64` or `x64`, to build for the other kind of Mac. Pass the same arch to `electron-builder`. |

> The firing-profile feature also needs an `ffmpeg` binary. Drop one at
> `resources/ffmpeg/ffmpeg(.exe)` before packaging to bundle it; otherwise the
> app falls back to an `ffmpeg` on the system `PATH`.

## Incomplete installs

`scripts/after-pack.cjs` runs the packaged Python (imports plus a real database
backup) and fails the build if anything is missing. A cross-build cannot run it,
so there the script only checks that the modules are present. On macOS it also
fails if any native file is for the wrong CPU. It also lists every
packaged file in `resources/bundle-files.json`. On the first start of each
version the app checks that list. If files are missing, for example because
Windows was restarted during a silent update, it says so and links to the
installer. Every Python child runs without the user's own `PYTHON*` variables
(`src/pyenv.js`).

## CI

`.github/workflows/build-desktop.yml` builds the Windows x64 installer on a
Windows runner and cross-builds the macOS arm64 one on an Intel Mac runner,
because GitHub's free Apple silicon runners are often unavailable. CI therefore
never starts the packaged Mac app: open it on a Mac after a change to the
packaging. GitHub retains the build artifacts for seven
days. Use **workflow_dispatch** to build unpublished candidates.

A `host-X.Y.Z` tag starts both installers and the Docker build in parallel.
Once Windows and both Docker architectures pass, CI publishes them together.
The signed `desktop/manifest.json` keeps the previous Mac installer and its
checksums available while the Mac job is queued or running.

The manifest's top-level version, commit and image identify the Windows and
Docker release. Each installer has its own signed version and commit. The
updater checks the platform version and file hashes before downloading.
Older manifests use the top-level version for both platforms.

GitHub cancels the Mac job if no Mac runner is free within 15 minutes. The
`Retry macOS runner` workflow then reruns it on the same tag, up to 12 attempts.
To start that by hand, run the workflow with the release's run ID. Mac publication
checks the live version, commit and Docker digest and updates only the Mac
files and signed manifest. If a newer release has shipped, retry the Mac job
on the newer release. Each publication refreshes the wiki independently.

### Signing / notarization

Unsigned builds are fine as CI artifacts but get blocked by Gatekeeper /
SmartScreen on end-user machines. Provide these repo secrets to get clean,
installable builds:

- macOS: `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD` (Developer ID cert) and
  `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` (notarization).
- Windows: `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` (code-signing cert; OV/EV).

## Dev run

```bash
cd host/desktop
npm ci
npm run build:resources   # one-time (or after changing the app / services)
npm start                 # launches Electron against ./resources
```

## Icons (optional)

Drop `build/icon.icns` (macOS) and `build/icon.ico` (Windows) for app icons,
and `build/trayTemplate.png` / `build/tray.ico` for the tray. Missing icons
fall back to the Electron default (and the tray is skipped).
