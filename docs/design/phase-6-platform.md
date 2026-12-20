# Phase 6: Platform

**Status:** plan, not started. Roadmap: Phase 6 (WebGL2 fallback; mobile quality tiers; plugin / package system;
networking; desktop export; docs, tutorials, templates).

Phase 6 takes games made in Messier to more devices and more places, and opens the engine to other people's code.
Each item has a goal, a design against what exists today, the files it touches, steps, tests and risks, as in the
[Phase 5 plan](phase-5-scale.md).

## Order

| Step | Item | Why here |
| --- | --- | --- |
| 1 | Mobile quality tiers | Phones are where most web games are played; Phase 5's features need a way to scale down |
| 2 | Docs, tutorials, templates | Runs alongside everything else, so new features ship documented |
| 3 | Plugin / package system | Lets people share scripts, prefabs and tools, which networking helpers and templates can then use |
| 4 | Networking | Needs packages for its helpers, and a determinism decision before rollback netcode |
| 5 | Desktop export | Packaging only; gains most once the rest is in |
| 6 | WebGL2 fallback (`[?]`) | Only if measured WebGPU coverage requires it (see below) |

## 1. Mobile quality tiers

**Goal:** the same project runs well on a phone and looks its best on a desktop, without the game's author maintaining
two versions.

**Design:**
- **Settings:** a `QualitySettings` object (`quality.ts`, GPU-free) that the renderer, particles and post-processing
  read each frame. It covers:
  - render scale (the output resolution as a fraction of the canvas);
  - antialiasing (MSAA, TAA, none);
  - shadow cascades and shadow map size;
  - the cluster grid and lights per cluster (Phase 5);
  - LOD bias;
  - particle count scale;
  - bloom on or off.
- **Presets:** `low`, `medium`, `high`, plus `auto`.
- **`auto`:** starts from the adapter's information and limits (`gpuAdapter.ts` already inspects the adapter, and
  warns when WebGPU draws on the CPU). A frame-time governor then steps the tier down after sustained slow frames and
  up after sustained headroom, with hysteresis so it doesn't oscillate.
- **Project and scene:** the project's default tier goes in project.json (written only when not the default, like
  `layers2D`). Scenes keep their artistic settings (`scene.post`, shadow distance); quality scales them.
- **Runtime API:** `quality.set('low')` and `quality.current` for in-game settings menus; agents get the setting in
  `get_project` and a tool to change it.
- **Editor:** the 2D view and Play size menu (which already previews phone screen shapes) gains a quality preview.

**Files:** new `quality.ts`, `renderer.ts`, `particleRenderer.ts`, `postProcessing.ts`, `project.ts` and
`projectFolder.ts` (manifest), `src/player.ts`, the editor's screen-shape menu, `src/agent/` tools.

**Steps:** settings and presets wired to the renderer; `auto` with the governor (unit-tested with a scripted frame-time
series); project setting and runtime API; editor preview; Lanternfall's phone setting measured on a real mid-range
phone.

**Risks:** desktop emulation lies about phone performance, so tiers are tuned on real devices.

**Status:** built: `quality.ts` (presets, `auto` and its governor), wired to the render scale, both shadow maps'
sizes, cascade and shadow layer caps, a light cap, the LOD bias, particles and bloom; the project's level (Build
Settings, project.json), the player and the runtime API; the editor's Play preview (a menu at the bottom right of the
viewport, shown in the 2D view and in Play); `get_quality` / `set_quality`. Left:
- **Antialiasing per tier.** A "none" mode needs main-pass variants with one sample and no velocity target (and sky,
  particle and tonemap pipelines for it), so tiers keep the scene's MSAA or TAA for now. MSAA is cheap on the tile-based
  GPUs phones have; TAA's extra pass is the one to drop on low.
- **The cluster grid.** Its size is compiled into the WGSL (`CLUSTER_WGSL`), so a tier can't change it without
  pipelines per grid; the light cap covers the cost for now.
- **The governor can't see headroom** past the display's refresh rate, and a phone in a 30 Hz power-saving mode looks
  slow to it: it would settle at low. GPU timings (`profiler.gpu`, where `timestamp-query` exists) could tell them apart.
- **Measuring on a real mid-range phone** (Lanternfall), then tuning the presets.

## 2. Docs, tutorials, templates

**Goal:** a newcomer goes from nothing to a published game without help, and every feature is documented when it
ships.

**Design:**
- **Templates:** `messier new` already makes a project from `starter` or `empty` (`src/cli/newProject.ts`). Add a few
  genre templates (a platformer, a top-down shooter, a menu-driven puzzle game), built by engine-only builders and kept
  current like the examples: a unit test plays each one and fails while its folder is stale.
- **The editor's ☰ → New Project…** offers the same templates.
- **Tested tutorials:** each wiki tutorial's end state is a project in the repository that a unit test opens and
  plays, so a tutorial can't quietly break when the engine changes.
- **Reference:** the script API reference generated from `messier.d.ts` (`scripts/messier-types.mjs` already bundles
  the declarations), so it's always complete.

**Files:** `src/cli/newProject.ts`, new template builders, the editor's start screen, a docs generation script, the
wiki.

**Risks:** docs drift; generated reference and tested tutorials are the answer.

## 3. Plugin / package system

**Goal:** share and reuse scripts, prefabs, assets and editor tools between projects and people.

**Design:**
- **A package is a folder:** `package.json` with a `messier` field naming what it contains (scripts, prefabs,
  assets, an optional editor extension). npm is the transport, so publishing, versions and scopes work as people
  expect; packages install into the project's `packages/` folder, with a lockfile recording exact versions.
- **Scripts import from packages:** `import { Grapple } from '@someone/grapple/Grapple'`. Today
  `scriptImportName()` (`scripting.ts`) accepts only `'./Name'`; it gains package specifiers, resolved against
  `packages/`. Package scripts compile like project scripts, so hot swap and diagnostics work the same.
- **Assets and prefabs** from packages appear in the Assets panel under the package's name, with their ids prefixed so
  they can't clash with the project's.
- **Editor extensions:** an API for adding panels, inspector sections for script components, Add-menu entries and
  agent tools. Extensions run unsandboxed (they're code like any npm package), so installing one asks for explicit
  trust, and the editor shows which packages are trusted.
- **Builds** include only what the built scenes use (`Project.usedAssetIds` already does this for assets).
- **Agents** get `add_package` / `remove_package`, and `check_project` reports missing or mismatched packages.

**Files:** `scripting.ts`, `projectFolder.ts` (packages folder, lockfile), `project.ts`, the Assets panel, a new
editor extension API module, `src/cli/` (`messier add`), `src/agent/` tools.

**Steps:** packages with scripts only; assets and prefabs; the lockfile and `messier add`; editor extensions behind the
trust prompt; agent tools.

**Risks:** supply-chain attacks through editor extensions; mitigated by the trust prompt and by showing what a package
contains before it's trusted. Breaking API changes in the engine break packages; packages declare the engine versions
they support.

## 4. Networking

**Goal:** multiplayer web games: talking to a server, and players connecting to each other.

**Design:**
- **`net` API (engine):** a WebSocket client with JSON and binary messages, reconnects and a per-frame message queue
  (so messages are handled in `update`, like input). `messier run` gets a fake transport so multiplayer scripts can be
  tested headlessly.
- **Peer to peer:** WebRTC data channels (reliable and unreliable) between players, with a small signaling server for
  the handshake (`messier serve --signal`, Node, no dependency beyond `node:http`, like the editor bridge's server).
- **Lobby helpers:** create a room, join by code or link, list peers; shipped as a package (step 3) rather than in the
  engine core.
- **Example:** a small two-player game as an example project, played by a unit test with two simulated peers.
- **Rollback netcode** needs a deterministic simulation (seeded randomness, fixed-step physics that gives the same
  result on every machine). That decision comes first; rollback is designed after it, not here.

**Files:** new `net.ts`, `src/player.ts` and `src/inputBinding.ts` (hosts), `src/cli/` (`serve --signal`, fake
transport for `run`), an example project.

**Risks:** NAT traversal fails for some players without a TURN relay, which costs money to run; documented, with TURN
configuration left to the game.

## 5. Desktop export

**Goal:** a downloadable game for Windows, macOS and Linux (and stores such as Steam later) from the same project.

**Design:**
- **Electron first.** It bundles Chromium, so WebGPU behaves the same as in Chrome on every desktop platform. The
  download is large (about 100 MB), which is acceptable for a desktop game.
- **Tauri later**, as the small option, once WebGPU in the system web views (WebView2 on Windows, WKWebView on macOS,
  WebKitGTK on Linux) is measured to be reliable enough.
- **What changes for a desktop game:**
  - save data goes to a file in the user's data folder, through the same `save.setStorage()` host hook the player uses
    for `localStorage` (`saveData.ts`);
  - fullscreen and window size settings, a window icon and title from the build settings;
  - quitting from the game (`app.quit()` exposed to scripts as a no-op on the web).
- **Building:** a **Desktop** target in Build Settings and `messier build --desktop`, producing zips per platform.
  Code signing is documented (it needs the author's certificates) rather than automated.

**Files:** `src/editor/build.ts`, `src/cli/build.ts`, `src/gamePage.ts` and `src/player.ts` (desktop host), a desktop
shell template, `scripts/player-plugin.mjs` (licenses).

**Risks:** platform packaging tools are a build-time dependency, kept out of the engine and the editor; unsigned
macOS apps are hard to open, so signing must be explained clearly.

## 6. WebGL2 fallback (`[?]`, gated)

**Decision first:** build this only if measured WebGPU coverage among players requires it. WebGPU now ships in the
major desktop browsers and on most current phones; the gap is older phones and some embedded browsers. Measure first:
the built player already detects when WebGPU is missing or software-rendered (`gpuAdapter.ts`), so a game can report
it, and that data decides.

**If built, the cost is large.** It would be a reduced **compatibility renderer** next to the WebGPU one, not a
port:
- no compute: particles simulated on the CPU, no light clustering (the old 128-light loop), no GPU culling;
- shaders translated from WGSL to GLSL at build time (a build-time tool, never in games);
- fewer post effects (no TAA; bloom optional), lower shadow quality;
- the frame graph's resource model mapped onto WebGL framebuffers.

Every renderer feature added afterwards would need two implementations, so this is a lasting cost, not a one-off.
Estimated at several months, which is why it waits for data.
