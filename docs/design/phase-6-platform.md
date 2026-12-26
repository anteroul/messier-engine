# Phase 6: Platform

**Status:** in progress: step 1 (mobile quality tiers) and step 3's reporting built. Roadmap: Phase 6 (mobile quality tiers; docs,
tutorials, templates; graphics coverage and WebGPU compatibility mode; installable web games; plugin / package
system; WebGL2 fallback; networking; native export for desktop and mobile).

Phase 6 takes games made in Messier to more devices and more places, and opens the engine to other people's code.
Each item has a goal, a design against what exists today, the files it touches, steps, tests and risks, as in the
[Phase 5 plan](phase-5-scale.md).

## Order

| Step | Item | Why here |
| --- | --- | --- |
| 1 | Mobile quality tiers | Phones are where most web games are played; Phase 5's features need a way to scale down |
| 2 | Docs, tutorials, templates | Runs alongside everything else, so new features ship documented |
| 3 | Graphics coverage: reporting, WebGPU compatibility mode | Measures who can't play, and reaches older Android phones with the same renderer |
| 4 | Installable web games | Home-screen games that play offline, on every phone, for a few days' work and no store |
| 5 | Plugin / package system | Lets people share scripts, prefabs and tools, which networking helpers and templates can then use |
| 6 | WebGL2 fallback | The largest item: a second, reduced backend for the phones and browsers WebGPU still misses |
| 7 | Networking | Needs packages for its helpers, and a determinism decision before rollback netcode |
| 8 | Native export: desktop and mobile stores | Packaging only; gains most once the rest is in, and mobile apps need the WebGL2 fallback |

Steps 5 and 6 don't depend on each other; the WebGL2 backend can start once step 3's measurements are in.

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

## 3. Graphics coverage: reporting, WebGPU compatibility mode

**Goal:** know how many players can't run a Messier game, and reach older Android phones without a second renderer.

**Where WebGPU stands (December 2026; recheck the [implementation status](https://github.com/gpuweb/gpuweb/wiki/Implementation-Status)
before each step):**

| Platform | WebGPU | Missed |
| --- | --- | --- |
| iOS / iPadOS | On by default since iOS 26, in every iOS browser (all WebKit) | iPhones that can't run iOS 26, and anyone who hasn't updated |
| Android, Chrome | Chrome 121+, Android 12+, Qualcomm and ARM GPUs; Imagination from Android 16 (Chrome 139) | Samsung Xclipse (Exynos) GPUs, older Android, devices without Vulkan 1.1 |
| Android, Firefox | Not shipped (behind a flag) | Every Firefox for Android player |

Published estimates put hardware WebGPU at roughly 80–85% of mobile users: about one phone player in six or seven
can't play. For games shared as links, that's too many, which settles the fallback question: Messier gets one (step 6).

**Design:**
- **Reporting:** the player already tells a software adapter from a GPU (`gpuAdapter.ts`) and shows a page when
  WebGPU is missing. It records which path it got (WebGPU, compatibility, WebGL2 later, software, none) and hands it
  to the game (`renderer.backend`, readable from scripts) and to an optional report URL in the build settings, so
  authors with analytics can count it. Nothing is sent anywhere unless the author sets one.
- **Compatibility mode:** Chrome 146 ships WebGPU's compatibility mode (`requestAdapter({ featureLevel: 'compatibility' })`),
  a restricted WebGPU on OpenGL ES 3.1, which covers Android devices whose Vulkan isn't usable. It's still WebGPU, so
  WGSL, the frame graph and the compute passes stay. `Renderer.create` asks for a core adapter first and a
  compatibility one when there's none, and that device runs at the `low` tier at most.
- **What compatibility mode takes away, and the changes it needs:**
  - **Storage buffers in the vertex stage:** the compatibility default is 0, and about half of such devices allow none.
    Every mesh and shadow vertex stage reads `objects`, `instances`, joints and morph data from storage buffers (group
    2). Those devices get vertex stages that read the same data from textures (`textureLoad` of `rgba32float` rows),
    written from the same CPU arrays: a variant key field (`objectSource: 'storage' | 'texture'`), as the shader
    variant system intends for bindings.
  - **One view dimension per texture** (`textureBindingViewDimension`): the environment cubes are written through
    `2d-array` views and sampled as cubes, so they're created with `cube` as their binding dimension and written
    through storage views only; the shadow maps are already `2d-array` everywhere.
  - **No cube arrays, fewer per-stage resources, no copies from compressed textures:** checked against the device's
    limits at startup; what doesn't fit turns off (GPU culling and occlusion culling fall back to the CPU path, as
    without `indirect-first-instance`).
- **Testing:** Dawn under Node can be forced onto its OpenGL ES backend, so `test:render` runs the scene a second
  time on a compatibility device and compares it with the core one at `low`.

**Files:** `gpuAdapter.ts`, `renderer.ts` (adapter request, limits), `pipelines.ts` (the variant), `meshData.wgsl`,
`shadow.wgsl`, `environment.ts`, `src/player.ts`, `src/gamePage.ts`, `src/editor/build.ts`, `tests/render`.

**Steps:** reporting; the compatibility adapter with features turned off by limits; vertex data from textures; the
environment cubes; the render test on the OpenGL ES backend; a real Android device without Vulkan.

**Risks:** compatibility devices are the slowest phones there are, so the `low` tier must be tuned on one. Driver
bugs on old OpenGL ES stacks; the render test catches only Dawn's.

**Status:** reporting built: `graphics.ts` (`graphics.backend` for scripts, `renderer.backend`, `GraphicsError` with a
reason), the page's startup script (`startupScript()` in `gamePage.ts`) and the report address (Build Settings,
`messier build --report-url`). The page checks for WebGPU before the runtime, in old-style JavaScript, because the
browsers without it are often too old to parse the runtime or inflate the project. Left: compatibility mode.

## 4. Installable web games

**Goal:** a player adds a Messier game to their phone's home screen and it opens full screen, offline, like an app,
with no app store and nothing for the author to sign.

**Design:**
- **Build Settings → Installable** (`Project.build.installable`, `messier build --installable`): the zip gets, next to
  `index.html`:
  - `manifest.webmanifest`: the title, `display: fullscreen`, an orientation (any, landscape or portrait, a build
    setting), background and theme colors, icons;
  - icons at 192 and 512 pixels (and a maskable one), from an image asset the author picks, or a plain default made
    from the title's first letter;
  - `sw.js`, a service worker that caches the page and every file of the build when it's first opened (split builds'
    `data/` files too, which `Project.fetchFile` then gets from the cache), so the game starts offline after one visit.
    The cache is named after a hash of the build, and a new upload replaces it on the next visit.
- **The page** links the manifest, registers the worker when the game is served over HTTP(S), and does nothing extra
  from `file://`, where service workers don't exist (a single-file game still plays from the disk as before).
- **iOS:** Safari has no install prompt; "Add to Home Screen" from the share menu uses the same manifest. The page sets
  the Apple touch icon and status bar meta tags too.
- **Save data** stays in `localStorage`, which an installed game keeps.

**Files:** `src/gamePage.ts` (manifest link, worker registration), a new `src/serviceWorker.ts` (built into the zip, no
DOM beyond the worker's), `src/zip.ts` callers in `src/editor/build.ts` and `src/cli/build.ts`, `src/player.ts`
(`fetchFile` through the cache), `project.ts` (the setting).

**Tests:** `test:ui` already serves and plays the built demo; it serves an installable build over HTTP, checks the
worker cached every file, then plays it again with the network off.

**Risks:** a stale cache keeps an old version running; the hash-named cache and "new version on the next visit" are
the answer, and the player can show a small "updated, reload" notice. Some hosts (itch.io) serve games from a path or
frame where a worker may not register; the game then simply isn't installable there.

## 5. Plugin / package system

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

## 6. WebGL2 fallback

**Decided:** build it. Step 3's table is why: iPhones before iOS 26, Firefox for Android and Samsung's Xclipse phones
have no WebGPU at all, compatibility mode or not.

**Goal:** a game that can't get WebGPU still plays, at the `low` tier's look, instead of showing an error page.

**Design:**
- **The fallback is the `low` tier and nothing more.** It never has to match `high`: `QUALITY_PRESETS.low` (render
  scale, one or two cascades, the light cap, no bloom) defines what it must draw, and a game on it stays at `low`
  whatever its level asks.
- **A backend interface first.** `Renderer` is WebGPU from end to end today. Before any WebGL code, the work that
  doesn't touch the GPU moves behind an interface both backends share: `DrawList` (groups, slots, culling, LOD
  choice), light selection, cascades and local shadow assignment, the 2D batches, `RenderStats`. The interface takes
  the frame's draws, lights and passes; the WebGPU backend is today's renderer behind it, and the scene, 2D, UI,
  editor and `tests/render` don't change. This is a pure refactor, checked pixel for pixel, and it lands on its own.
- **The WebGL2 backend:**
  - **No compute:** particles simulated on the CPU into a vertex buffer (the same `ParticleStep`s, the same spawn
    rules); lights through a fixed loop over the frame's most relevant lights (the `low` cap), not clusters; CPU culling
    only; foliage culled on the CPU (`cullFoliage()` already exists as the compute pass's reference); no occlusion
    culling.
  - **Shaders:** GLSL ES 3.0 generated from the WGSL at build time (a translator such as naga or Tint in a build
    script, never in games), checked in CI for every variant `allMeshVariantKeys()` lists for this backend.
  - **Instancing:** object data from a texture, as compatibility mode's vertex stages do (step 3), so both share it.
  - **Post-processing:** MSAA, no TAA; tone mapping as a fullscreen pass; no bloom (off at `low` anyway).
  - **Shadows:** the cascades in a depth texture array, point and spot shadows within the `low` tier's six layers.
  - **Sky lighting:** the environment cubes are baked once per sky change with render passes into each face instead
    of compute (rarely, so the cost is fine).
  - **The frame graph** keeps declaring passes; this backend maps transients onto framebuffers and renderbuffers.
- **What isn't there says so:** a feature the backend can't draw (GPU-only effects, a future compute feature) is listed
  in `renderer.limits`, the editor warns when a scene relies on one, and `messier check` reports it for projects that
  target the fallback.
- **The editor stays WebGPU-only;** the fallback is for players. Play's quality menu gains a WebGL2 preview (the
  editor can create a WebGL2 context next to its WebGPU one), so authors see it without a second device.
- **Every renderer feature from here on** ships with a WebGL2 path or an entry in `renderer.limits`. That's the
  lasting cost, and why the `low` tier bounds it.

**Files:** `renderer.ts` split into the interface and `renderers/webgpu/`; new `renderers/webgl2/`; `particles.ts`
(CPU simulation), `foliageRenderer.ts`, a shader translation script, `src/player.ts` (backend choice),
`gpuAdapter.ts`, `tests/render` (both backends), the editor's Play quality menu.

**Steps:** the backend interface (pure refactor); WebGL2 meshes, materials and lights; shadows; 2D and the overlay; CPU
particles and foliage; the environment bake; the player choosing it; the editor preview; tuning on an iPhone on iOS
18 and a Samsung Xclipse phone.

**Risks:** the largest item in Phase 6, estimated at several months. Two backends double the surface for rendering
bugs: `tests/render` runs every scene on both and compares them at `low` within a tolerance. Shader translation
can fail on WGSL features GLSL ES lacks; keeping the translated set in CI shows it when a shader change breaks it.

## 7. Networking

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

## 8. Native export

The same project as an app: on desktops first, then in the mobile stores. Both wrap the built game in a shell around a
web engine rather than porting the engine, so a game behaves the same everywhere.

### Desktop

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

### Mobile stores

**Goal:** the same project as an iOS and Android app, for the App Store and Google Play.

**Design:**
- **A web-view shell (Capacitor or a small one of our own),** not a native engine: the game runs in the system's web
  view exactly as in the browser. On iOS that's WebKit, which has WebGPU from iOS 26; on Android, whether the system
  WebView has WebGPU on every device must be measured first. That's why this comes after the WebGL2 fallback: where the
  view has no WebGPU, the game still runs.
- **What changes for a mobile app:**
  - save data through the same `save.setStorage()` hook, into the app's own storage;
  - the screen orientation, the status bar and the safe area (notches) from the build settings, the latter readable
    from scripts so HUDs stay clear of it;
  - the app's icon and splash from the installable game's settings (step 4);
  - pausing when the app goes to the background (audio, `Time`), which the browser does for a tab but a shell must
    pass on.
- **Building:** a **Mobile** target in Build Settings and `messier build --android` / `--ios`, producing a project for
  Android Studio and one for Xcode with the game inside; the final signed build is made there. Building needs those
  tools and the author's developer accounts, so it's documented rather than automated, like desktop signing.

**Files:** as for desktop, plus a mobile shell template and `src/player.ts` (the mobile host: lifecycle, safe area).

**Risks:** store review rules for web-view apps (Apple asks for app-like behavior, which a full-screen game has);
Android web views that lag behind Chrome; the shell's own updates. Measure WebGPU in the Android WebView on real
devices before starting.
