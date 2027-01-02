# Changelog

User-visible changes to Messier Engine, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) (while 0.x: minor for features or
breaking changes to saved files or the scripting API, patch for fixes).

Add a line under **Unreleased** with every user-visible change.
`npm run release -- <patch|minor|major|x.y.z>` turns it into a version.

## [Unreleased]

## [0.17.0] - 2027-01-02

### Added

- Code search in the Scripts tab. `Ctrl+F` opens a find bar over the open script: every match is highlighted, the
  count shows which one is selected, `Enter` / `Shift+Enter` (or `F3`) step through them, and it can match case, whole
  words or a regular expression. `Ctrl+Shift+F` (from anywhere) searches the code of every script: the matching lines
  replace the script list, and clicking one opens its script there.
- Search boxes in the hierarchy and the Assets panel: type part of a name to see only the matching objects (with their
  parents) or files. `Ctrl+F` jumps to the search, `Enter` selects every matching object, and `Esc` clears it.
- Quality tiers (`high`, `medium`, `low`, and `auto`) so one game runs on phones and looks its best on desktops.
  Lower tiers render fewer pixels, with smaller shadow maps and fewer cascades, fewer lights, coarser levels of detail
  sooner, fewer particles and (low) no bloom; scenes don't change. A built game starts at the project's level (Build
  settings → Quality, saved in project.json); `auto`, the default, starts at medium on phones and low without a
  graphics card, then follows the frame rate. Scripts change it with `quality.set()`; Play previews any tier from the
  viewport's quality menu; agents get `get_quality` and `set_quality`.
- *UI width* next to *UI height* (inspector, nothing selected; `scene.uiWidth`): screen-space UI is then scaled to fit
  both the height and the width of the screen, so a layout made for a landscape screen shrinks to fit a phone in
  portrait instead of running off its sides. `uiScale()` takes the width as two optional arguments.
- Graphics reporting. Scripts read what the game draws with from `graphics.backend` (`webgpu`, `software` or `none`) and
  `graphics.gpu`. With a *Graphics report* address in the build settings (or `messier build --report-url`), a built game
  posts there once per visit which graphics it got, or why it got none, so you can count the players it doesn't run for.
  Without an address nothing is sent.
- The assistant tries out what it makes: it plays a copy of a scene in the background with scripted input (`run_scene`)
  and checks the whole project (`check_project`), then fixes what they report.
- Grok: the assistant signs in to xAI with an API key.
- The assistant's chats are kept in the browser per project and can be picked up again, and long ones are summarized
  when they near the model's context limit instead of failing. The arrow beside *New chat* lists them, to switch between
  chats at any time.
- Snapshots (☰ → *Snapshots…*): a copy of the whole project is kept in the browser before each assistant session, or
  when you ask, and can be restored, in a project folder too.
- What the assistant costs: each reply shows its price where it's known, with limits per message and per month in its
  account screen.
- Pictures from the assistant: with an OpenAI, Gemini or xAI key it can generate textures, sprites and other images
  (`generate_image`), kept as assets of the project.
- 🎤 in the assistant takes a message by voice, in browsers with speech recognition.
- Agents drive the open editor through `messier mcp`: open scenes, select, frame, set the view, play, stop, send input
  and see how Play is going. An editor whose project isn't in the server's folder is paired with a code (☰ → *Connect to
  an Agent…*), and `messier mcp --editor` runs without a folder.
- Agents build levels faster: `create_objects` makes up to 300 objects in one call (primitives, copies of an object, or
  placed prefabs and models), and `create_prefab` saves an object as a prefab. `apply_prefab` saves what was
  changed on one instance into its prefab, so the others follow.
- The editor asks whether you trust a project from elsewhere before running its scripts, since scripts run in the
  editor's page and could read what it keeps in the browser. Until then the project opens with its scripts off. It asks
  once per folder.
- Agent evals (`npm run eval`): 21 tasks that measure how well a model builds with the engine's tools.

### Changed

- New logo: the editor's toolbar and the browser tab show the Messier app icon, and the official logos (icon and
  wordmark, in black and white) are in `public/brand/`.
- The assistant is told to build levels as objects in the scene, with a small script per kind of thing, instead of one
  script that makes and runs the whole game. The `AGENTS.md` of new projects says the same to coding agents.
- Build settings: hints sit under their settings, and the dialog scrolls in short windows.

### Fixed

- OpenAI's newer reasoning models work in the assistant. They refused every message (HTTP 400), because tools need
  OpenAI's Responses API with them; OpenAI is now called through it, without storing the conversation there.
- *Apply* on a prefab instance no longer doubles the objects that were added to that instance.
- Built games in old browsers without WebGPU say so, instead of staying blank or claiming the game is damaged; pages
  not served over HTTPS say that's why.
- Built games on phones: the game fills the visible screen, so UI anchored to the bottom is no longer hidden behind
  the browser's toolbars.

## [0.16.0] - 2026-12-19

### Added

- **Occlusion culling:** large groups of look-alike meshes (the ones culled on the GPU) aren't drawn where nearer
  surfaces hide them. The camera's view draws what was visible last frame, builds a depth pyramid from it, and draws
  the rest only if the pyramid doesn't hide it, so nothing pops in late. Lanternfall's valley draws about 145 fewer
  objects and 12% fewer triangles, and its GPU time falls from 1.52 to 1.28 ms. `renderer.occlusionCulling` turns it
  off; the profiler's counters show how many objects it hid.
- Split builds: Build Settings' **Assets: Separate files** (and `messier build --split`) keeps a game's large assets as
  files beside its page, each fetched when the first scene that needs it loads, for a faster start on web hosts. Such
  a game must be served over HTTP; opened from the disk it says so.
- Terrain: **＋ Add → Terrain** makes a heightfield ground (its heights a new `.terrain` asset), colored by its object's
  material and drawn in chunks that get coarser with distance. A static Rigid Body with the new *terrain* shape makes
  it solid; clicks and ray casts hit it, navmesh bakes walk on it, and Foliage on it (or a parent) grows over it. The
  `set_terrain` agent tool sets its size and texture scale.
- Terrain sculpting: the Terrain section's **Raise**, **Lower**, **Smooth** and **Flatten** tools shape it with a brush
  dragged over it in the viewport, one undo step per stroke; its `.terrain` asset is saved as you go.
- Terrain layers: up to four ground materials (a color, a texture repeating every so many meters, a roughness) that
  blend over a terrain where they're painted: **＋ Layer** in its section, then 🖌 on a layer and drag. Without layers
  the object's material colors it, as before. `.terrain` files gain the painted weights (version 2; version 1 still
  opens).
- LOD Group: a component (**+ Add… → LOD Group**, `set_lod_group`) that makes an object's children hand-made levels of
  detail, drawing one by the group's size on screen, optionally none when it's tiny; glTF models with `MSFT_lod` import
  as one.
- Compress textures: Build Settings' new option (and `messier build --compress-textures`) turns the project's PNG and
  JPEG textures into KTX2 in the game, those inside `.glb` models included, each encoded for its use (base colors
  small; emissive, normal and data maps sharper, data linear; UI images left alone); an image's or model's
  **Compress in builds** (its asset menu) opts it out. *When smaller* (the default; `--compress-textures`) keeps only
  what makes the game smaller: an image whose KTX2 would grow stays, and nothing is compressed unless the savings repay
  the transcoder the game then carries (about 1.1 MB). *Always* (`--compress-textures-always`) keeps every texture
  compressed for the GPU memory.
- KTX2 textures: `.ktx2` images (Basis Universal) import like PNGs, and glTF models using `KHR_texture_basisu` load;
  they stay compressed on the GPU (BC7, ASTC or ETC2, whichever it takes), four times smaller than plain textures.
  Games that use them carry the transcoder (about 1 MB); others don't.
- glTF models with geometry compressed by `EXT_meshopt_compression` (what gltfpack and other modern tools write)
  import instead of being refused; the engine decodes them itself, with no added dependency.
- Levels of detail: a mesh's **Level of detail** checkbox (or `update_object`'s `lod`) draws simplified copies of it
  as it gets small on screen, built automatically, with shadows one level coarser still. A field of spheres drops
  from 706,000 to 134,000 triangles and looks the same.
- HDR skies: `.hdr` (Radiance) panoramas import like other images and keep their full brightness, so a sun or moon
  in the image glows and lights the scene as bright as it really is. Lanternfall's night sky is one, with a bright moon
  and stars.
- Fog: the scene's new **Fog** section (and `set_scene_settings`' `fog`) fades surfaces into a color with distance,
  optionally lying low with a height falloff; meshes, terrain, foliage, particles and gradient or image skies all fade
  by their own distance. Lanternfall's valley has night mist.
- Lanternfall's valley is a terrain now (heights and four painted layers in one `.terrain` asset, with a collider), and
  its benchmark flight passes low through the grass.
- Foliage: a **Foliage** component (**+ Add… → Foliage** on an object, or the `set_foliage` agent tool) scatters copies of a
  source object's mesh and material (grass, flowers, stones) over the meshes of its object and everything under it:
  so many per square meter, seeded, on slopes and heights in range, thinning out with distance. The copies aren't
  objects: the GPU culls them each frame and draws them with indirect draws. Lanternfall's grass is now one Foliage of
  about 50,000 tufts, which take 0.04 ms of CPU and 0.02 ms of GPU culling a frame.
- Foliage grows where you paint it: **🖌 Paint** in its inspector section paints its density with a soft brush over the
  surface (with Erase, out), one undo step per stroke, saved with the scene.
- Foliage sways in the wind (*Wind*, *Wind speed*, *Wind toward °*), shadows included; casts point and spot light shadows
  as well as the sun's; can switch to a simpler mesh past a distance (*LOD source*, *LOD distance*); and the profiler
  panel shows how many copies the GPU drew.
- Lanternfall, a new example project: a night valley with 640 lanterns that are all shadow-casting
  point lights and about 50,000 grass tufts, sized past what the renderer handles today on purpose. Its **Benchmark** scene
  flies a fixed 60-second path and reports frame times, CPU and GPU time; `npm run bench` in `tests/` runs it in
  headless Chromium and prints a row for its `BENCHMARK.md`. It's what Phase 5 (clustered lighting, GPU culling, LOD,
  terrain) is measured against.

### Changed

- Levels of detail are built while a scene loads (and about a quarter faster), instead of stopping the first frame
  that draws a large mesh with Level of detail on.
- Large groups of look-alike meshes (16 or more) are culled on the GPU, for the camera and every shadow view, levels of
  detail included, where the device supports it; small groups stay on the CPU, where an object out of view costs
  nothing. Lanternfall: 0.16 ms less CPU culling per frame, the same picture. Draw counts in the stats arrive a few
  frames late then.
- Built games are much smaller: a game whose scenes and scripts use no physics is built without the physics engine
  (about 550–700 kB instead of over 5 MB; Build Settings' **Physics: Always** and `messier build --physics always`
  include it anyway), and the project inside every game is compressed (the demo's page went from 6.1 to 5.3 MB).
- Terrain chunks changing their level of detail no longer make the renderer regroup every draw: on the Lanternfall
  benchmark about 500–560 fps instead of 450, with the slowest 1% of frames about 20% faster.
- Clustered forward lighting: a frame draws up to 4,096 lights in view (was 128), and each pixel only works through the
  lights that reach it instead of all of them. The view is split into 16 × 9 × 24 clusters, and a compute pass lists
  each cluster's point and spot lights every frame. In Lanternfall's benchmark (RX 6600, 1920 × 1080) every lantern in
  view now lights (about 160 used to go dark), the GPU's time per frame drops from 6.4 to 3.0 ms, and the slowest 1% of
  frames from 33 to 120 fps.
- Less CPU time preparing each frame's draws: every mesh keeps its place in the GPU's instance data and is only
  written again when it moves or changes, which meshes batch together is worked out again only when the scene's meshes
  or their materials change, and each view culls by world-space boxes kept with that data. In Lanternfall's benchmark
  the CPU's culling and batching takes 1.4 ms a frame instead of 3.9, and the frame rate goes from about 190 to 370
  fps.

### Fixed

- The Controls (help) window scrolls when it's taller than the window, and its descriptions line up in one column
  instead of shifting with the longest key binding.
- Waterworks example: the bridge's planks no longer cut into each other or the banks as it sways (they hang as slats
  with gaps), the bridge's anchor posts no longer show through the bank, the canal walls reach the canal floor and the
  water no longer flickers against them, and the cannon sits on its stand with the barrel resting on the carriage.

## [0.15.0] - 2026-12-17

### Added

- A 2D view in the editor (the **2D** button or `2`): the game's screen through its camera, where screen-space UI is
  shown, selected and dragged. The 3D view no longer draws the UI over the world or lets it catch clicks. A size menu
  previews the 2D view and Play at a screen shape (16:9, 4:3, phones in portrait…). Adding UI switches to the 2D view.
- `Image2D`, a 2D component that shows an image (**＋ Add → 2D → Image** or **Screen Image (HUD)**): in the world like a
  sprite, or on the screen as part of the HUD. It is tinted by `color`, can show one `region` of the image (a sprite
  sheet frame, which a clip can animate) and can keep the image's aspect ratio. Scripts can also draw images for one
  frame with `draw2d.image()`, and agents set it with the `set_image2d` tool.
- 2D layers: named draw layers for 2D, bottom to top (`Background`, `Default`, `Foreground` and `UI` to start; edit them
  in **☰ → 2D Layers…**, saved in project.json). Shapes, images, text and widgets pick one with `layer` and draw over
  every lower layer, then by `order` within it; widgets take clicks in the same order. `draw2d.layer(name, order)` draws
  between them from scripts. Agents list and set them with `get_2d_layers` / `set_2d_layers`, and `messier check` warns
  about 2D renderers naming a layer the project doesn't have. Renaming a layer in the dialog renames it in the scenes'
  objects too (prefab assets keep the old name).
- `Mask2D`: cuts the 2D drawn by its object and everything under it to a rectangle, for scrolling lists, inventories and
  panels (**＋ Add → UI → Scroll Area** makes a masked panel with a column of lines). Masks nest, can be rotated and work
  in world space; clicks and the editor's picking skip what a mask hides.
- Nine-sliced images: `Image2D.border` (image pixels, left, bottom, right, top) keeps an image's corners at their size and
  stretches its edges and middle, so one frame image fits panels of any size (`borderScale` for world space). `flipX`
  and `flipY` mirror an image, and `fill` / `fillOrigin` show part of it, for health and loading bars.
- Widgets can wear images instead of their drawn shapes: `Button.image`, `Toggle.image` / `checkImage`, `Slider.image`
  / `fillImage` / `handleImage` and the new widgets' images, nine-sliced by `imageBorder` and tinted by their colors.
  Picking a widget's first image in the inspector turns its color white, and image rows offer the project's images.
- New widgets: `ProgressBar` (a value shown as a bar filled from any side, cut rather than squeezed), `TextField` (a
  one-line box the player types into, with a caret, Backspace, Delete, Home/End, a password mode and a length limit;
  `changed` and `submitted` signals) and `Dropdown` (a list of options that opens over everything; `changed`). While a
  text field has the keyboard the game's scripts get no keys; built games bring up the keyboard on touch screens.
  Scripts can read typing themselves with `input.textInput` / `input.typedText` after setting `input.wantsTextInput`.
  Agents set them with `set_progress_bar`, `set_text_field`, `set_dropdown` and `set_mask_2d`.

### Changed

- Past 128 lights, a frame draws the most relevant ones (near or strong, in view) instead of the first 128 the scene
  added, so a lantern lit late no longer stays dark right next to the player. Lights out of view are skipped, which also
  makes scenes with many lights cheaper to draw. The editor's stats and the profiler show how many lights were over the
  cap (`RenderStats.lightsDropped`).
- Every edit in the inspector is an undo step, not only materials and lights: cameras, rigid bodies and joints, 2D and
  UI, audio, particles, navigation, animators, behaviour parameters and the scene's settings too.
- 2D at the same layer and order draws by the hierarchy: children over their parents, later siblings over earlier ones.
  It used to follow the order the components became active in, which could put a panel over the text inside it.

## [0.14.1] - 2026-12-10

### Fixed

- Material and light edits in the inspector are undo steps. A slider drag, a scrub or typing a number is one step.
- When a tool outside the editor deletes the open scene's file (a generator rebuilding the folder, say), the editor no
  longer writes it straight back: it stays deleted until the scene changes, and a notice says so. A scene with unsaved
  changes is still written again, so they aren't lost.
- Rotations near ±90° show their exact Euler angles (90, not 89.98) in the inspector and the agent tools.
- Editor bridge: a flush while the editor is loading a scene waits for it, and says so when it can't finish instead of
  reporting the files as written. A `bridge.json` left by a server that was killed is retried less and less often
  (10 s, doubling to five minutes) instead of every 10 s; a restarted server is still found at once.

## [0.14.0] - 2026-12-10

### Added

- `messier mcp` and the editor work together: an editor with the project folder open connects to the server (through
  `.messier/bridge.json`, no setup), and the agent's changes to the open scene show at once, each one an undo step
  named after it ("Claude Code: set transform Cube"). Other scenes and project tools still work on the files, after
  the editor saved. A **● MCP** chip in the toolbar shows the connection and its last changes, and disconnects.
  `--no-bridge` turns it off.
- A warning when the browser draws WebGPU on the CPU instead of the graphics card (Chrome's SwiftShader fallback, which
  Chrome on Linux uses when Vulkan is off, or Mesa's llvmpipe), since everything then runs many times slower: a toast
  in the editor with how to turn Vulkan on, and a note players can close in built games.
- Animation through the agent tools (the MCP server, `messier tool` and the assistant): `create_animation_clip` makes an
  `.anim` clip (or an editable copy of a model's), `set_animation_keys` / `remove_animation_keys` key any property the
  Timeline can (rotations in Euler degrees, linear, step or cubic with tangents), `set_animation_clip` sets labels,
  events and the frame rate, `add_animator_clip` / `remove_animator_clip` put clips on animators, and
  `get_animation_clip` reads any clip back. `screenshot` takes a `pose` (an animator, a clip and a time) to check a frame.
  Clips made this way open in the Timeline like any other; in the editor, each call is an undo step.

### Changed

- Each scene keeps its own undo history while the project is open: switching to another scene and back no longer
  clears it. A prefab change made in the editor or outside still clears the histories of the scenes not shown.

### Fixed

- The assistant, the MCP server's `write_script` and new projects' `AGENTS.md` told models that scripts can only import
  from `'messier'`; they now say scripts import each other by file name, as they can since 0.13.0.

## [0.13.0] - 2026-12-10

### Added

- Streamed sounds: right-click a sound in the Assets panel → **Stream** to play long music from the encoded file as
  it plays instead of decoding it into memory when the scene loads. It still goes through its Audio Source's volume,
  pitch, bus and 3D panning. The setting is saved in the sound's `.meta` file (and in packed projects and builds);
  `clip.streamed` tells scripts.
- Scripts import each other: `import { clamp01 } from './Tuning'`, `import Health from './Health'` (the class, for
  `getComponent()`, `instanceof` or a subclass). A script without a default export is a module of shared code and
  isn't offered as a component. Changing a script recompiles and hot-swaps the scripts that import it; a circular
  value import is a compile error (import types with `import type`).
- `messier check` (`npm run messier -- check <folder>`): checks a project folder without changing it and reports
  what's wrong, by file and line: assets that don't load, scripts that don't compile or type-check, scenes that load
  with warnings, and build settings that point at missing scenes. `--json` prints the report for tools and coding
  agents; the exit code says whether the project is clean.
- The `messier` command line does the rest of a project's work without the editor: `new` (a project to start from, with
  an AGENTS.md for coding agents), `info`, `run` (plays a scene headlessly with scripted input and a seeded
  `Math.random`, and reports script errors, console output and where objects ended up), `screenshot` (renders a scene
  to a PNG through WebGPU for Node), `build` (the game as File → Build makes it) and `tool` (runs one agent tool).
- `messier mcp <folder>`: a Model Context Protocol server, so coding agents read and edit a project's scenes and scripts
  through validated tools (objects, transforms, every component's fields, behaviours, scripts that must compile, scene
  settings, headless runs, screenshots, builds). Changes are saved to the scene files, which an open editor picks up.
- The assistant (✦ AI in the toolbar, Ctrl+I): sign in to Anthropic, OpenAI, Google Gemini, OpenRouter (with its own
  sign-in page) or a local OpenAI-compatible server, and describe changes for the model to make in the open scene.
  Every tool call is one undo step, deleting asks first, and it can look at the scene through a screenshot.
- Gamepads: any connected pad, read in the standard layout, with codes that go wherever a key's does
  (`input.pressed('GamepadSouth')`, `'GamepadLeftStickUp'`…). Sticks and triggers are analog (`input.value()`, through a
  dead zone), `input.gamepads` / `input.gamepad(n)` keep several pads apart for local multiplayer (`stick()`,
  `trigger()`, their own `pressed`…), and `input.rumble()` shakes them. Built games and Play in the editor read them.
- Touch: `input.touches` lists every finger on the view (position, where it started, this frame's movement, `began`,
  `ended`), and `input.screenRay(x, y)` casts through any point. The first finger still acts as the mouse.
- Input actions: name what the player does (`jump`, `steer`, `move`) and bind it to keys, mouse buttons and gamepad
  controls under **☰ → Input…**, by pressing them or from a list; they're saved in `project.json`. Scripts read an
  action wherever a key code goes (`input.pressed('jump')`), axes with `input.axis()` and directions with the new
  `input.vector()`. `horizontal`, `vertical` and `move` are built in and can be rebound; scripts can rebind for a
  session (`input.setAction()`, `resetActions()`, `pressedCodes` for "press a key").
- `messier run` and `run_scene` press gamepad buttons and move sticks and triggers on a stand-in pad, and touch the
  screen; the MCP server and the assistant get `get_input_actions`, `set_input_action` and `remove_input_action`;
  `messier check` reports actions bound to controls that don't exist.
- GPU particles: a `ParticleSystem` component (**＋ Add → Particle System**) emits sprites that the GPU simulates and
  draws, up to 100,000 per system. They start from a point, sphere, hemisphere, cone or box around the object's +Y,
  with a rate and bursts in looping or one-shot cycles, ranges for lifetime, speed, size, rotation and spin, gravity,
  drag and turbulence, size and color over their life, stretching along their motion, an optional texture, additive or
  alpha blending, and world or local space. The editor previews every system live, draws its emitter's shape and has
  an inspector section for it; scripts call `play()`, `stop()`, `emit(count)` and `clear()`. Systems save with scenes,
  can be overridden in prefabs and animated by timelines, and agents set them with `set_particles`.
- Game UI: `Button`, `Toggle`, `Slider` (also a progress bar) and `VirtualStick` widgets, drawn like the 2D shapes
  (**＋ Add → UI**), and `Layout2D`, which stacks an object's 2D children in a column or a row. While the game runs, the
  new `ui` system gives them the mouse and every finger (a stick and a button work at once) and takes those presses from
  the game; the keyboard and gamepads move the focus between widgets, press them and cancel (`ui.focus()`,
  `ui.cancelled`). Scripts hear `clicked` and `changed`. A button with an `action` and a virtual stick press input
  actions, so on-screen touch controls drive the same `input.pressed('jump')` and `input.vector('move')`.
- `scene.uiHeight` (**UI height** in the scene's settings): screen-space 2D is laid out for a view that tall and
  scaled to the real one.
- Scene loading reports progress (`sceneManager.progress`, the `loadProgress` signal), and built games show a progress
  bar while scenes load. `sceneManager.preload()` loads a scene in the background, so switching to it later is
  instant.
- Navigation: a **NavMesh Surface** bakes the walkable area from the scene (floors no steeper than a slope, with
  headroom, joined by steps, kept an agent's radius from walls), and **NavMesh Agents** walk paths over it, speeding up,
  braking, turning and steering round one another (`agent.setDestination(point)`, `arrived`). **NavMesh Obstacles** are
  cut out of it (again when they move) or steered round. `scene.navigation` finds paths, the nearest walkable point,
  clear straight walks and random points. The editor shows the navmesh while a surface is selected (**＋ Add →
  Navigation**); the MCP server and the assistant get `set_nav_mesh_surface`/`agent`/`obstacle`, `bake_nav_mesh` and
  `find_path`, and `messier check` warns about agents with nothing to walk on.
- Tweens and timers for scripts: `this.tween(target, { position: [0, 3, 0] }, 1, { ease: 'backOut' })` animates any
  numbers or lists of numbers (rotations turn the short way), with eight easing curves, delays, repeats and yoyo;
  `this.after(1, fn)` and `this.every(0.5, fn)` call later. Both can be awaited (`await this.after(1)`), run on game
  time (or `unscaled`, for pause menus), wait while their behaviour is switched off and stop with it. Lifecycle hooks
  can be `async`; an error after an `await` pauses the behaviour like any other.
- Save data: `save.set('best', 1200)` / `save.get('best', 0)` keep values between sessions, in the player's browser
  for a built game (by its title, so updates keep them) and per project in the editor (**☰ → Clear Save Data**
  forgets them). `messier run --save` and the `run_scene` tool start a run with given save data and report it.
- The audio mixer: sounds play through named buses (an Audio Source's **Bus**, `audio.play(clip, { bus })`), each
  with a volume, mute, solo, a low-pass filter (muffled: under water, behind a wall) and `fadeTo()` for cross-fades and
  ducking. **☰ → Audio Mixer…** sets the project's buses up (saved in `project.json`); scripts reach any bus with
  `audio.bus(name)`. The MCP server and the assistant get `get_audio_buses`, `set_audio_bus` and `remove_audio_bus`.
- Scene streaming: `sceneManager.loadAdditive()` loads a scene into the running one, under its own root object, and
  `unloadAdditive()` takes it away; the `SceneStreamer` component (**+ Add… → Scene Streamer**) does that by distance,
  so a big level can be split into chunks that come in as the player nears them and go behind them.
- `input.pressAction()` / `releaseAction()` press actions from scripts, `input.consume()` hides a key's press from the
  game, `input.lastDevice` says whether the keyboard, the mouse, a gamepad or touch was used last, and touches taken by
  the UI are marked (`TouchPoint.ui`).

### Changed

- The toolbar's Profiler button is an icon, and the toolbar is tighter on narrower windows, so Play and Build fit.
- `input.axis('horizontal')` and `'vertical'` also read the left stick and the D-pad, so with a gamepad they give values
  between -1 and 1, not just -1, 0 and 1.

## [0.12.0] - 2026-12-07

### Added

- **Outpost**, a new example project (`examples/Outpost/`, `npm run generate:outpost`): a first-person shooter in a
  walled yard at dusk. Mouse look and a rifle against three waves of hover drones, with cover, explosive barrels,
  medkits and ammo. Everything in it comes from an imported model kit (`outpost.glb`) made into prefabs: the scene is
  prefab instances, the scripts instantiate bolts, effects and later waves at runtime, and Heavy Drone is a prefab
  variant of Drone.
- Mouse input for scripts: buttons are `input` codes like keys (`'MouseLeft'`, `'MouseRight'`, `'MouseMiddle'`,
  `'MouseBack'`, `'MouseForward'`), plus `input.mousePosition`, `mouseDelta`, `scroll` (the wheel), `mouseOver`,
  `mouseRay()` (the world ray under the pointer) and `lockPointer()` for mouse look. Built games and Play in the editor
  forward the mouse; right click and Back/Forward go to the game instead of the browser.
- **Waterworks**, a new example project (`examples/Waterworks/`, `npm run generate:waterworks`): a physics platformer
  where every obstacle shows a physics feature. The player is a character controller; a crate pushed onto a pressure
  plate (a trigger) swings a hinged gate open; a laser fence stops crates but not the player (layers); a raft moored by
  a spring carries the player across a canal on its current (water); a bridge of hinged planks sags under swinging
  hammers that knock the player off (collision events); and a cannon's CCD balls ring a thin gong.
- `GameObject.prefabMissing`: whether an instance's prefab failed to load (the object is a placeholder that saves
  the instance unchanged).

### Fixed

- A character controller moved by setting its position from inside the physics step (a respawn in `onTriggerEnter`)
  jumped back when `move()` ran later in the same frame.
- Character controllers couldn't jump on displays faster than 60 Hz: the first few centimeters of a jump still counted
  as grounded. A move that goes up now leaves the ground.
- Character controllers could sink slowly into the floor while standing (Rapier's snap to ground pushed the capsule
  in). The engine now snaps to the ground itself, the capsule sits a skin width above the object's origin (so a
  character placed on the floor rests on it), and `move()` waits for the first physics step.

## [0.11.0] - 2026-12-03

### Added

- The Assets panel shows previews: models and prefabs rendered on a transparent background, images scaled down,
  sounds as their waveform and animation clips as their curves (with their events as ticks), marked with a clapper
  board. A size slider in its title bar resizes them, from a list (all the way left) to large icons.
  `Renderer.renderToPixels()` renders a scene into an image offscreen, and `RenderOptions.target` into any texture.
- Panels resize by their edges: drag the hierarchy's right edge, the inspector's left edge or the top of the assets
  and timeline dock; in the Scripts tab, the script list, the side panel and the bottom of its Problems section (a
  resize cursor shows over them; double-click resets, arrow keys work once focused). Sizes are remembered.
- Preferences (**☰ → Preferences…**, `Ctrl+,`): a light theme (or one that follows the system; sound and animation
  previews in the Assets panel are redrawn in its colors), the code editor's font size, gizmo snap steps, viewport
  orbit and zoom sensitivity, fly speed, whether the grid shows at start, mute, and a button that resets the panel
  layout. They're kept in the browser (with the panel sizes, the asset icon size and mute, which carry over), not in
  the project.

- **Aquarium**, a new example project (`examples/Aquarium/`, `npm run generate:aquarium`): a reef under water whose
  creatures show off the animation system. Squids with skinned tentacle arms jet through state machines whose clips
  fire events; neon tetras and angelfish share one set of `.anim` clips (a Swim / Dart blend tree with root motion and
  an additive fin layer); a manta ray beats its wings on cubic keys; a pufferfish puffs up with morph targets;
  jellyfish pulse, glow and rise through morph targets, a light channel and an event; and a treasure chest opens on a
  timeline clip. A camera tours them and explains each one.

- Capsule, convex hull and triangle mesh colliders: a rigid body's *Collider* can be `capsule` (`radius`, and
  `height` along local Y), `convex` (the hull of the object's mesh) or `mesh` (its triangles, for static and
  kinematic bodies; dynamic ones use the hull). Switching the shape in the inspector fits it to the mesh, and the
  editor outlines capsules as well.

- Triggers, collision layers and collision events: a rigid body's *Trigger* (`isTrigger`) reports what passes
  through it instead of pushing it; *Layer* (0–15) and *Collides with* (a mask) choose which bodies meet. Behaviours
  get `onCollisionEnter` / `onCollisionExit` (with the other body, a contact point and normal, and the relative
  velocity) and `onTriggerEnter` / `onTriggerExit`, on both objects, after each physics step.
- Joints: a `Joint` component (**+ Add… → Joint**) connects a body to another object's body (a path) or to the
  world: `fixed`, `hinge`, `ball`, `slider` or `spring`, with limits and a motor for hinges and sliders. The editor
  draws the selected joint's anchor and axis.

- Character controller: a `CharacterController` component (**+ Add… → Character Controller**) moves an upright
  capsule by `move(delta)` from a script, sliding along walls, walking up steps (`stepHeight`) and slopes
  (`slopeLimit`), snapping to the ground and pushing dynamic bodies; `isGrounded`, `velocity` and `hits` tell the
  script how it went. Rigid bodies collide with it and triggers notice it. Built on Rapier's character controller.
- Physics ray casts: `scene.physics.raycast(origin, direction, { maxDistance, mask, ignore })` returns the first body
  or character along a ray.

- Continuous collision detection: a dynamic rigid body's *Continuous (CCD)* (`ccd`) sweeps its motion each step, for
  small, fast bodies.
- Water: a `WaterVolume` component (**+ Add… → Water Volume**) is a box of water that dynamic bodies float or sink
  in by their mass for their size (`density`), slowed by drag and carried by its `flow`. Bodies float as eight parts,
  so rafts and boats right themselves.

### Changed

- A new script starts from an empty template (`start()` and `update()` with nothing in them) instead of an example
  that spins its object.
- **Physics runs on [Rapier](https://rapier.rs):** rigid bodies are now simulated by Rapier (WebAssembly) instead of
  Messier's own solver, with a BVH broad phase, so stacks are steadier and scenes with many bodies stay fast. The
  `RigidBody` component, its settings and scripts that use it (`velocity`, `addForce`, `addImpulse`, `wake()`,
  `resetState()`, kinematic bodies moved by their transform) work as before, but things don't move exactly as they
  did. Rapier adds about 4.5 MB (1.8 MB gzipped) to the editor and to every built game; built games carry its Apache
  2.0 license in their runtime, and the editor build ships it as `THIRD-PARTY-LICENSES.txt`.
- New scenes solve physics with 4 iterations per step instead of 10 (saved scenes keep theirs).
- Project folders get a `.gitignore` (when they have none) that keeps `.messier/` out of version control: the editor
  writes the script types there again whenever it opens the project, so they no longer need committing, and engine
  updates no longer change every project's files.
- Scripting API: `RigidBody.sleepTime` is gone (Rapier decides when bodies sleep). Code that steps scenes with rigid
  bodies outside an `Engine` must `await initPhysics()` first; `Engine.create()` does it.

### Fixed

- The demo's Main scene: the panel behind the "Messier Engine" sign is wide enough for the title.
- The hierarchy, inspector and other panels show their scrollbar when they hold more than fits, instead of hiding it
  until scrolled.

## [0.10.0] - 2026-12-02

### Added

- **Skeletal animation:** skinned glTF models now load with their skeletons and bend on the GPU, cast shadows as they
  are posed, and are culled by where their bones carry them. Their animation clips (linear, step and cubic spline
  keys of translation, rotation and scale) load too: such a model gets an **Animator** on its root, which plays its
  first clip in Play mode. The inspector sets the clip, speed, looping and whether it plays on start; scripts call
  `animator.play('Walk')`. Clips are saved with scenes as references into the model, like its meshes.
- **Animation blending, layers and state machines:** `animator.crossFade('Run', 0.3)` blends from one clip into
  another. An animator can run a state machine per layer: parameters (float, int, bool, trigger) that scripts set
  (`setFloat`, `setTrigger`…), states that play a clip or a 1D blend tree, and transitions with conditions, exit
  times and crossfades. Layers above the base cover it by their weight, only on the objects under their mask, or
  add their clips' motion on top (additive). The inspector edits the state machine as JSON (a graph editor comes
  later), the parameters' defaults, and shows each layer's state during Play.
- **Timeline animation (engine):** clips can animate any saved number, boolean or color field of an object
  (`light.intensity`, `material.baseColor`, `shape2d.fillColor`, `active`, a script's parameters…), not only its
  transform, and blend those like transforms. Clips carry labels and events: `animator.gotoAndPlay('open')`,
  `gotoAndStop`, `pause` / `resume`, and events that call the method of their name on the object's scripts and emit
  `animator.animationEvent`; `animator.finished` reports a clip that doesn't loop reaching its end. Clips can be
  `.anim` assets (JSON, one per file) that load with folder projects; drag one onto an object to add it to its
  Animator.
- **Timeline panel:** the **◷ Timeline** tab on the viewport's bottom edge (or **◷** in the toolbar, or `T`) opens a
  dope sheet under the viewport for the selected object's animator. Scrub the ruler to preview a clip without running the scene (saving, copying and Play keep the objects
  as they were), make new `.anim` clips, key properties at the playhead, move and delete keys, set their
  interpolation, and add labels and events (events no script handles are marked). **● Rec** turns every edit to an
  object under the animator into keys. Clips from models are read-only until **Make editable** copies them. The
  inspector marks the fields a clip of the object's animator animates (red while recording), with the clips in the
  label's tooltip. `Ctrl+C` / `Ctrl+X` copy or cut the selected keys and `Ctrl+V` pastes them at the playhead, in the
  same clip or another. **◐ Onion** outlines the poses a few frames before (red) and after (blue) the playhead: 2D
  shapes and text, mesh boxes and skeleton bones, choosing how many ghosts and how many frames apart.

- **Morph targets:** glTF meshes with blend shapes load with them, and their weights animations load into the
  model's clips. Each object drawing such a mesh has its own weights (the inspector's **Morph Targets** section, a
  slider per target; `morphWeights` in scripts and clips), blended on the GPU before skinning, in shadows too.
- **Root motion:** with the Animator's **Root motion** on, a clip's root bone moving across the ground moves the object
  instead, so a walk cycle walks (where the object faces, through loops, blends and crossfades), while the bone keeps
  its place and its height still animates. **Root bone** picks the bone (Auto: the shallowest one a clip moves);
  scripts read `rootMotionDelta`.

### Changed

- The **Assets** panel moved from under the hierarchy to a dock under the viewport, which it shares with the timeline
  (one at a time). Tabs on the viewport's bottom edge, **▤ Assets** and **◷ Timeline**, switch between them or hide
  the dock; the hierarchy gets the whole left column.

## [0.9.0] - 2026-11-28

### Added

- **Bloom:** light brighter than a threshold glows over its surroundings. The scene inspector's new **Post processing**
  section sets its strength (**Bloom**, 0 is off and the default), **Threshold** and **Scatter** (how far it spreads);
  scripts use `scene.post`. The demo's glowing orb blooms.
- **Temporal antialiasing:** **Antialiasing** in the same section switches the scene from 4× MSAA to TAA, which
  renders one jittered sample per pixel and blends it with the previous frames, following each object's motion. It
  also smooths shimmering highlights, thin lines and fine textures that MSAA leaves aliased, at the cost of a slightly
  softer image. The editor's grid, gizmos and 2D stay multisampled either way.

### Changed

- **Image-based lighting:** gradient and image skies now light the scene properly. When the sky changes it's baked
  into a prefiltered reflection map (one blur per roughness) and an irradiance map, so rough metals show a smoothly
  blurred sky instead of a resampled one, ambient light comes from the whole sky around a surface, and reflections
  dim at grazing angles as they should (split-sum BRDF). Mirror-like surfaces no longer show the sun twice (its disc
  in the sky reflection and its light's highlight).

## [0.8.0] - 2026-11-27

### Added

- **Transparent materials:** a material's new **Blend** setting (inspector, `material.blend`) is `opaque` (as before),
  `alpha` (glass, smoke: mixes by the base color's alpha, set with the new **Opacity** row) or `additive` (fire,
  beams: adds light). Blended meshes are drawn after the opaque ones, sorted back to front, don't write depth and
  cast no shadows. glTF materials with `alphaMode: BLEND` load as `alpha`.
- **Cascaded shadows:** the sun's shadows now follow the camera out to the scene's **Shadows to** distance
  (`scene.shadowDistance`, default 50 m), split into up to four **Cascades** (`scene.shadowCascades`) that keep
  near shadows sharp and still reach far, with soft transitions between them and a fade at the end. Shadow edges no
  longer shimmer as the camera moves or turns.
- **Point and spot light shadows:** **Cast shadows** now works on point and spot lights too. Up to twelve spot
  lights or two point lights (or a mix) cast shadows at once; the ones nearest to the view get them first. The demo's
  spot light casts them now.
- **Twilight Heist**, a new example project (`examples/TwilightHeist/`, `npm run generate:heist`): a stealth game in a
  castle garden at dusk. Sneak past sweeping watchtower lamps to take six coins; whatever a lamp lights sees you, so
  the shadows of hedges and statues are where you hide. It shows cascaded, spot and point light shadows, alpha-blended
  stained glass and water, and additive flames, halos and fireflies.

### Changed

- `scene.shadowExtent` (a box around the camera's target) is replaced by `scene.shadowDistance` (how far from the
  camera shadows reach). **Scene format 3**: older scenes are upgraded on load, with three times their extent as the
  distance. Scripts that set `shadowExtent` need to set `shadowDistance` instead.

### Removed

- Neon Run's engine drone.

## [0.7.0] - 2026-11-23

### Added

- **Profiler** (the ⏱ Profiler toolbar button or `F2`, also during Play): a viewport overlay with a frame-time graph,
  the engine's CPU time by phase (fixed update with scripts and physics apart, update, late update, matrices,
  render, audio), GPU time per render pass (shadow, main, tonemap, overlay; needs the browser's `timestamp-query`
  feature) and the renderer's counters. Scripts can time their own code with `profiler.begin(name)` /
  `profiler.end()` from `'messier'`. Nothing is measured while the panel is hidden.

- **Frustum culling:** meshes outside the camera's view aren't drawn, and shadow casters outside the shadow map
  aren't rendered into it. `renderer.frustumCulling = false` turns it off; the stats bar and the profiler show how
  many were culled.
- **Instancing:** objects that share a mesh and have materials that look the same (duplicates, pooled objects,
  prefab instances) are drawn with one instanced draw call. Nothing to set up: change one copy's material and it
  simply leaves the batch. `RenderStats` gained `instances` and `culled`, and `materialsEqual()` is exported.

### Changed

- `RenderStats.drawCalls` counts batches, so it drops where instancing applies, and `shadowCasters` counts only the
  casters inside the shadow map.

### Fixed

- Alpha-tested materials (alpha cutoff) now cast shadows with matching holes.

## [0.6.0] - 2026-11-18

### Added

- **Material maps:** normal, metallic-roughness, occlusion and emissive textures, with `normalScale` and
  `occlusionStrength`. glTF models load all of them; OBJ/MTL loads `map_Ke` and normal maps (`norm`, or `map_Bump`
  as Blender writes it). Normal maps need no tangents: the shader derives them per pixel from the UVs. The inspector
  has a row for each map, and scenes save them.
- **Material Lab example project** (`examples/MaterialLab/`, written by `npm run generate:materials`): a gallery that
  adds the maps one at a time, a wall of hull plating under a sweeping light, and an orbiting sun. Space toggles the
  maps in Play.
- **Prefabs:** drag an object from the hierarchy onto the Assets panel (or right-click → Create Prefab) to save it
  with its children as `assets/<Name>.prefab`, then place instances from the Assets panel. Scenes save an instance
  as a link plus its changes (edited fields, removed and added objects), so editing the prefab updates every
  instance except where it overrides it. The inspector shows an instance's changes and can Apply them to the
  prefab, Revert them or Unpack the instance. Prefabs can contain other prefabs, and a prefab made from an instance
  is a variant. Prefab files edited outside the editor update their instances. Scripts spawn instances with
  `scene.instantiate('Name')`, and built games include every prefab.

### Changed

- **Scene format version 2:** scene and prefab files carry a format version, and files from older versions are
  upgraded when they load (and saved in the new format). Version 2 saves the base color texture as
  `baseColorTexture` (it was `texture`) and adds prefab instances. Older Messier versions refuse version 2 scenes.

### Fixed

- A project folder no longer briefly reports a file the editor just wrote as removed and added again.

## [0.5.0] - 2026-11-17

### Changed

- **License:** from this version, Messier is licensed under the PolyForm Shield License 1.0.0 instead of MIT, with
  additional permissions (`LICENSE-EXCEPTIONS.md`): you may use, modify and share Messier and make and sell games
  with it, but not sell or offer Messier itself or a competing product. Versions up to 0.4.0 stay available under
  MIT.
- `examples/Demo/` left the engine repository: `npm run generate:demo` writes it, and it's a git repository of its
  own, like any game project.

## [0.4.0] - 2026-11-17

### Changed

- **Projects are folders**, like in Godot and Unity: `project.json`, one `scenes/<Name>.messier` file per scene,
  one `scripts/<Name>.ts` file per script, and `assets/` for imported files. Every asset has a `.meta` file with the
  id scenes refer to, so files moved or renamed together with it keep working. Folder projects are saved as you
  work (Chrome and Edge). Other browsers keep the project in the browser and download it as a `.zip` of the same
  folder.
- `.messier` now means a scene file. Single-file projects from earlier versions still open; save one to turn it
  into a project folder.
- The demo project in the repository is the folder `examples/Demo/`.

### Added

- Live asset sync: files copied into `assets/` from outside the editor appear in the new **Assets** panel within a
  second, loaded; changed files reload wherever they're used.
- The **Assets** panel: drag models and sounds into the viewport or hierarchy, images onto objects or the sky;
  rename and delete assets.
- Scripts edited outside the editor (VS Code) hot-reload, even during Play.
- Project folders get `.messier/messier.d.ts`, the types of the `'messier'` module scripts import from, and a
  `tsconfig.json`, so VS Code type-checks and autocompletes scripts instead of reporting "Cannot find module
  'messier'".
- **Export to Folder…** and **Export as .zip** write a copy of the project (script types included) without moving
  the editor to it.

## [0.3.0] - 2026-11-16

### Added

- Skies: a gradient sky with a sun disc that follows the scene's directional light, or an equirectangular (2:1)
  panorama image. Gradient and image skies also light the scene: metals reflect them, blurrier with roughness.
  Set them in the inspector's new *Sky* section (with nothing selected), or drop an image onto the viewport.
- Topple has a daytime sky that its sea and metals reflect.

### Fixed

- Textures loaded into a material with **Load…** are now saved with the project (they were lost on reload).

## [0.2.0] - 2026-11-16

### Added

- Audio: an `AudioSource` component that plays a clip from its object, in 2D or positioned in 3D relative to the
  camera being rendered, with volume, pitch, loop, play on start and min/max distance.
- Sound files (`.wav`, `.mp3`, `.ogg`, `.flac`, `.m4a`) import like models: they're saved inside the `.messier`
  project and included in game builds.
- A built-in sound-effect synthesizer with presets (coin, laser, explosion, hit, jump, powerup, blip, select, thump
  and a looping hum). Synthesized sounds are saved as their parameters, so they need no files.
- Editor: **＋ Add → Audio Source**, an *Audio Source* inspector section (clip picker, ▶ preview, **Vary**), a 🔊
  mute button in the toolbar and a ♪ hierarchy icon.
- Script API: `play()`, `stop()` and `playOneShot()` on sources, and `audio.play(clip, { position, … })`,
  `audio.muted` and `audio.masterVolume`. See `docs/scripting.md`.
- Sound in all demo games.

## [0.1.0] - 2026-11-14

First version.

### Added

- WebGPU forward PBR renderer: metallic-roughness shading, ACES tone mapping, directional shadow maps, up to 128
  directional, point and spot lights, reversed-Z depth.
- glTF 2.0 and OBJ/MTL model loading, from a URL or dropped files.
- Unity-style scene graph: GameObjects with a cached `Transform` and components, groups, deferred destroy,
  `instantiate`, signals and a fixed-step `Time` clock.
- Perspective and orthographic camera components.
- Rigid body physics with box and sphere colliders.
- TypeScript scripts written in the editor's code editor, compiled as you type and hot-reloaded into a running
  scene, with a keyboard `input` API.
- 2D shapes and SDF text, in world space or as a screen-space HUD.
- Editor: hierarchy with multi-selection and a context menu, inspector, move/rotate/scale gizmos, undo/redo, Play
  mode on a copy of the scene.
- Projects: several scenes, scripts and imported models in one `.messier` file, with an autosave in the browser.
- Game builds: a `.zip` with one self-contained `index.html` playing the scenes chosen in the build settings, with
  `sceneManager` to switch scenes at runtime.
- Demo project with the Arcade menu and the Neon Run, Topple, Starfall and Gem Rush games, also saved as
  `examples/Demo.messier`.
- The version is shown in the ☰ menu and the help dialog.

### Fixed

- The script editor's caret drifted from the highlighted text.

[Unreleased]: https://github.com/anteroul/messier-engine/compare/v0.17.0...HEAD
[0.17.0]: https://github.com/anteroul/messier-engine/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/anteroul/messier-engine/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/anteroul/messier-engine/compare/v0.14.1...v0.15.0
[0.14.1]: https://github.com/anteroul/messier-engine/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/anteroul/messier-engine/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/anteroul/messier-engine/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/anteroul/messier-engine/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/anteroul/messier-engine/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/anteroul/messier-engine/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/anteroul/messier-engine/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/anteroul/messier-engine/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/anteroul/messier-engine/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/anteroul/messier-engine/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/anteroul/messier-engine/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/anteroul/messier-engine/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/anteroul/messier-engine/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/anteroul/messier-engine/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/anteroul/messier-engine/releases/tag/v0.1.0
