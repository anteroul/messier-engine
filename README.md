# Messier Engine

A browser-based 3D engine written in TypeScript on **WebGPU**, with a built-in
real-time scene editor. What changed in each version: [CHANGELOG.md](CHANGELOG.md).

- **Forward PBR renderer**: metallic-roughness GGX shading, ACES tone mapping,
  4× MSAA or temporal antialiasing (TAA), bloom, reversed-Z depth, base color, normal,
  metallic-roughness, occlusion and emissive textures with GPU-generated mipmaps
  (normal maps need no stored tangents).
- **Dynamic lights and shadows**: up to 128 directional, point and spot
  lights, all updated every frame from the scene graph. The first
  shadow-casting directional light gets up to four cascaded shadow maps that
  follow the camera; point and spot lights cast shadows too (twelve spot
  lights or two point lights at once, nearest first).
- **Transparency**: alpha-blended (glass, water) and additive (fire, glows)
  materials, sorted back to front.
- **GPU particles**: particle systems simulated and drawn on the GPU (tens of thousands each): cone, sphere, box and
  point emitters, bursts, gravity, drag, turbulence, size and color over a lifetime, velocity stretching, textures,
  additive or alpha blending, in world or local space. The editor previews them live.
- **2D shapes and text**: rectangles (optionally rounded), ellipses, regular
  polygons and arbitrary paths, filled and outlined, plus signed-distance-field
  text that stays sharp at any size, with outlines, alignment and wrapping.
  Either in the world (on the object's XY plane, depth tested) or on screen as a
  HUD anchored to the viewport. Scripts can also draw immediate-mode shapes and
  text with `draw2d`.
- **Cameras**: perspective or orthographic camera components on scene
  objects. Play renders through the active camera, and scripts can move it
  or change its lens.
- **Model loading**: glTF 2.0 (`.gltf` + `.bin` + images, or binary `.glb`)
  and Wavefront OBJ + MTL, either from a URL or by dragging files onto the
  viewport.
- **Skeletal animation**: skinned glTF meshes, deformed on the GPU, and their
  animation clips, played by an `Animator` component that imported models get
  on their root (linear, step and cubic spline keys), with crossfades, layers
  (masked or additive) and state machines with 1D blend trees, and root motion.
- **Morph targets**: glTF blend shapes blended on the GPU by a weight per
  target (before skinning), set in the inspector or animated by clips.
- **Timeline animation**: clips can key any saved number, boolean or color
  field (a light's intensity, a material's color, `active`, a script's
  parameters) besides the transform, with labels (`gotoAndPlay('open')`) and
  events that call script methods. The **Timeline** panel previews, keys and
  records `.anim` clips in the editor.
- **Navigation**: a NavMesh Surface bakes the walkable area from the scene (Recast-style voxels: slopes, steps,
  headroom and the agent's radius), and NavMesh Agents find paths over it (A* and string pulling), follow them and
  steer round one another. Obstacles are cut out of it, again when they move, or steered round; scripts also ask for
  paths, the nearest walkable point, clear straight walks and random places to wander to.
- **Rigid body physics** on [Rapier](https://rapier.rs) (WebAssembly): a
  `RigidBody` component with box, sphere, capsule, convex hull and triangle
  mesh colliders, triggers, collision layers, collision and trigger events
  for scripts, joints (fixed, hinge, ball, slider, spring, with limits and
  motors), a character controller (walls, steps, slopes, pushing), ray
  casts, continuous collision detection and water volumes (buoyancy, drag
  and currents), dynamic / static /
  kinematic bodies, friction, restitution, damping and sleeping, with a BVH
  broad phase, at a fixed step.
- **Skies**: a gradient sky with a sun that follows the scene's directional
  light, or an equirectangular panorama image. The sky also lights the scene
  by prefiltered image-based lighting (split sum): metals reflect it, blurrier
  the rougher they are, and it gives soft ambient light.
- **Audio**: an `AudioSource` component plays imported sound files (`.wav`,
  `.mp3`, `.ogg`…, saved inside the project) or sound effects from a built-in
  synthesizer (lasers, coins, explosions, from a few parameters, no files), in
  2D or positioned in 3D relative to the camera, through the Web Audio API. A mixer routes sounds through named
  buses (music, sfx…), each with its own volume, mute, solo, low-pass filter and fades. Long music can
  stream as it plays instead of being decoded into memory when it loads (right-click the sound in the
  Assets panel → **Stream**).
- **Scene loading and streaming**: scenes load asynchronously with progress (built games show a bar), can be
  preloaded while another plays, and can be streamed into the running one: `sceneManager.loadAdditive()` or a
  `SceneStreamer` that brings a chunk of a big level in as the player comes near and takes it away behind them.
- **Game UI**: buttons, toggles, sliders (and progress bars) and on-screen joysticks that draw like the 2D shapes, a
  layout that stacks them, and a UI system that gives them the mouse, every finger, the keyboard and gamepads (focus
  moves with the arrows or the D-pad), taking clicks on them from the game. Touch controls press input actions, and
  the UI scales to the screen from a design height.
- **Input**: the keyboard, the mouse (pointer lock for mouse look), gamepads (standard layout, analog sticks and
  triggers, rumble, several pads for local multiplayer) and multi-touch, plus input actions: named controls
  (`jump`, `move`) bound to any of them and rebindable, so scripts don't hard-code devices.
- **TypeScript behaviour scripts**: write behaviours as TypeScript classes in
  the editor's built-in code editor (syntax highlighting, live error markers,
  auto-indent). Scripts compile as you type and hot-reload into a running
  scene. The TypeScript-to-JavaScript step is a small built-in type stripper,
  so there's no compiler dependency. Scripts get tweens (eased, delayed, repeating, yoyo), timers
  (`await this.after(1)`) and save data that persists in the player's browser.
- **Real-time editor**: hierarchy tree with drag-and-drop re-parenting, live
  inspector, move/rotate/scale gizmos with snapping, undo/redo, duplicate and
  delete, and a Play mode that runs behaviours (scripts) and restores the scene
  when you stop.
- **Game builds**: the **Build** button next to Play (or **☰ → Build…**) picks and orders the scenes (Unity-style
  build settings) and downloads the game as a `.zip` holding one self-contained
  `index.html` that runs anywhere WebGPU does, even straight from disk.
- **One runtime dependency**: physics is [Rapier](https://rapier.rs) (Apache
  2.0; built games carry its license). The math, loaders, renderer and UI are
  all in this repo; the other npm packages are build tools (Vite, TypeScript,
  WebGPU types).

![Editor overview in the light theme: the Outpost example's walled arena of crates, barrels and cover walls under a dusk sky in the viewport, with its HUD, the hierarchy of walls, the scene settings in the inspector, and the kit's prefabs in the Assets panel](docs/screenshot.png)

## Running on NixOS (flake)

The flake provides Node.js 22 and everything else you need. You don't have to
install Node globally.

```sh
# Start the dev server (runs `npm install` on first use), then open http://localhost:5173
nix run

# Or work inside a dev shell with node/npm on PATH
nix develop
npm install
npm run dev

# Reproducible production build (static files in ./result/share/messier-engine)
nix build

# Serve that production build on http://localhost:8080
nix run .#serve
```

> **Tip:** Flakes copy the *whole directory* into the Nix store when it isn't a
> git repository, including `node_modules`. Run `git init && git add -A`
> first. After that, Nix only sees tracked files, which is much faster.

After changing npm dependencies, update `npmDepsHash` in `flake.nix`:

```sh
nix run nixpkgs#prefetch-npm-deps -- package-lock.json
```

### Other systems

Any machine with Node.js ≥ 18:

```sh
npm install
npm run dev        # dev server with hot reload
npm run build      # type-check + production build into dist/
npm run preview    # serve dist/
```

## Browser requirements

WebGPU needs a secure context. `localhost` counts as one.

| Browser | Notes |
| --- | --- |
| Chrome / Edge 113+ | Works out of the box on Windows, macOS and ChromeOS. |
| Chromium on Linux | Enable `chrome://flags/#enable-unsafe-webgpu`, or start it with `--enable-unsafe-webgpu --enable-features=Vulkan`. |
| Firefox 141+ | Enabled on Windows. On Linux/macOS set `dom.webgpu.enabled` in `about:config` (or use Nightly). |
| Safari 26+ | Supported. |

If WebGPU isn't available, the viewport shows an explanation instead of the scene.

## Using the editor

| Input | Action |
| --- | --- |
| Left click | Select. The first click on a model selects its root; click again to drill into the part under the cursor. |
| `Ctrl`+click / `Shift`+click | Add to or remove from the selection / select a range in the hierarchy. The inspector and gizmo show the last clicked object. |
| Right click in the hierarchy | Context menu: undo/redo, create (as a child of the item under the cursor), cut/copy/paste, paste as child, duplicate, delete, visibility |
| Left drag on empty space / Alt + left drag | Orbit |
| Middle drag / Shift + left drag | Pan |
| Mouse wheel | Zoom |
| Right drag + `W` `A` `S` `D` / `Q` `E` | Fly (hold Shift to go faster) |
| `W` / `E` / `R` | Move / rotate / scale gizmo |
| `X` | Toggle snapping (0.25 units, 15°, 0.1 scale) |
| `F` (or double-click in hierarchy) | Focus selection |
| `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` | Undo / redo |
| `Ctrl+D` / `Del` | Duplicate / delete the selection (copies go right after their originals, named `Cube (1)`…) |
| `Ctrl+X` / `Ctrl+C` / `Ctrl+V` / `Ctrl+Shift+V` | Cut / copy / paste objects / paste as child of the active object (while the hierarchy or viewport has focus) |
| `Ctrl+A` | Select all objects (while the hierarchy or viewport has focus) |
| `P` | Play / stop (during Play, plain keys go to scripts; `Esc` stops) |
| `Ctrl+E` | Switch between the **Scene** and **Scripts** tabs |
| `Ctrl+I` | The assistant (**✦ AI**): sign in to an AI provider, then describe changes for it to make (see [The assistant](#the-assistant)) |
| `Ctrl+S` / `Ctrl+Shift+S` | Save now / save to a new project folder (in the code editor, `Ctrl+S` also compiles now) |
| `Ctrl+O` | Open a project folder |
| `Ctrl+Shift+B` | Build settings: choose the game's scenes and download it as a `.zip` |
| `Ctrl+,` | Preferences (also **☰ → Preferences…**): theme (dark, light or the system's), code font size, snap steps, viewport camera speeds, grid at start, mute, panel layout; kept in the browser, not the project |
| `Ctrl+/` / `Tab` | In the code editor: toggle comment / indent (`Shift+Tab` outdents) |
| `G` / `H` | Toggle grid / light and camera helpers |
| `C` | Look through the scene camera (Play turns this on) |
| `F2` | Profiler overlay: frame-time graph, CPU time by phase, GPU time per render pass, renderer counters (works during Play) |
| `T` | Timeline: preview, key and record the clips of the selected object's animator (drag the ruler to scrub, keys to move them, Ctrl+wheel to zoom, Del deletes keys, Ctrl+C / Ctrl+X / Ctrl+V copy, cut and paste keys at the playhead) |
| `Esc` | Deselect |
| `?` | Shortcut overview |

- **Gizmo handles:** drag an arrow (move), ring (rotate) or cube (scale) to
  constrain to one axis. Drag the center handle to move in the screen plane,
  or to scale uniformly.
- **Inspector:** drag the colored `X`/`Y`/`Z` tags (or any number label) left
  and right to scrub a value. Hold Shift for ×10, Alt for ×0.1. Values update
  live while objects move or animate.
- **Projects and scenes:** a project is a folder, like in Godot or Unity:

  ```
  MyGame/
    project.json          name, build settings, start scene, input actions, mixer buses
    scenes/Main.messier   one file per scene (JSON)
    scripts/Player.ts     one file per script
    assets/               imported models, images and sounds, and prefabs (*.prefab), in any subfolders
      models/ship.glb
      models/ship.glb.meta   the file's id, which scenes refer to
    tsconfig.json         lets VS Code check scripts against…
    .messier/messier.d.ts …the types of the 'messier' module (rewritten by the editor)
    .gitignore            leaves .messier/ out of version control
  ```

  The **☰** menu creates (**New Project…**), opens (`Ctrl+O`) and saves
  projects, renames the open scene (type in its name field and press Enter),
  adds and deletes scenes, and builds the game; the picker next to it switches
  scenes (not during Play). With nothing selected, the inspector renames the
  project and scene or deletes the scene. Switching scenes clears undo.
  - A project folder is **saved as you work**: about a second after a change,
    the scene, script and `project.json` files that changed are written. The
    ☰ menu shows the folder's name. The next visit offers to reopen it (the
    browser asks for permission again).
  - **Assets sync live.** Anything copied into `assets/`, from the file manager
    or another program, shows up in the **Assets** panel (under the viewport; its **▤ Assets** tab shows and hides it)
    within a second, loaded and ready to drag into the viewport (models and
    sounds), onto an object (images become its texture) or onto the sky.
    Changing a file reloads it everywhere it's used. Every asset gets a `.meta`
    file with its id; move or rename a file together with its `.meta` and
    scenes keep finding it (renaming in the Assets panel moves both).
  - **Scripts are files too.** Edit `scripts/*.ts` in VS Code and the editor
    picks up the change and hot-reloads it, even during Play. Every project
    folder the editor writes gets `.messier/messier.d.ts` (the types of the
    `'messier'` module scripts import from) and a `tsconfig.json` using it, so
    VS Code type-checks and autocompletes scripts. The types are updated when
    the project opens in another version; an existing `tsconfig.json` is left
    alone. The editor also adds a `.gitignore` (unless there is one) that keeps
    `.messier/` out of git: the editor writes it again, so a fresh clone gets
    its types the first time it's opened.
  - **Export** (☰ → **Export to Folder…** or **Export as .zip**) writes a copy
    of the project, script types included, without moving the editor to it.
  - Folders need the File System Access API: Chrome or Edge. The first visit
    (and any other browser) works on a project **kept in the browser**
    (IndexedDB, saved about a second after a change); **Save** (`Ctrl+S`) puts
    it into a folder, or in other browsers downloads the same folder as a
    `.zip` (also **☰ → Download as .zip**). **Open Project…** reads a project
    folder there too, keeping changes in the browser.
  - Single-file `.messier` projects from before version 0.4 still open (drop
    one on the viewport or import it); save to turn one into a folder. A scene
    file (`.messier`) dropped on the editor joins the project as a scene.
  - Saving during Play stops Play first, so the files have the edit-time scene.
  - Scene and prefab files carry a format version. Files from older versions
    open and are saved again in the current format; a file from a newer version
    is refused rather than misread.
  - Meshes are saved by reference (primitive parameters, or which asset they
    came from), never as vertex data. Meshes created by scripts at runtime
    can't be saved; Save tells you which objects lost theirs.
- **Prefabs:** drag an object from the hierarchy onto the **Assets** panel (or
  right-click it → **Create Prefab**) to save it with its children as
  `assets/<Name>.prefab`; the object becomes an *instance* of it. Drag the
  prefab into the viewport or the hierarchy, or double-click it, to add more.
  Instances are tinted in the hierarchy. A scene saves an instance as a link
  plus what it changes (edited fields, removed and added objects), so editing the
  prefab reaches every instance except where an instance overrides it. The
  inspector's *Prefab* section counts an instance's changes and has **Apply**
  (write them into the prefab; every instance in the scene updates), **Revert**
  (drop them) and **Unpack** (make plain objects). A prefab can contain
  instances of other prefabs, and a prefab made from an instance is a *variant*
  of that prefab. Prefab files are JSON: edited outside the editor, their
  instances update within a second. Scripts add instances with
  `this.scene.instantiate('Name')`.
- **Building a game:** the toolbar's **Build** button (also **☰ → Build…**, `Ctrl+Shift+B`) opens the build
  settings. Tick the scenes to include and drag them (or use ▲/▼) into order:
  the first one starts the game, and the numbers are the build indices that
  `sceneManager.loadScene()` takes. **Build** downloads `<title>.zip` with one
  `index.html`: the engine runtime, the scripts (compiled when the page loads)
  and the scenes and imported models they use, all inline. Open it in a
  WebGPU browser or upload it to any static host (itch.io, GitHub Pages…). The
  game plays through each scene's camera, full window, with the keyboard, mouse, gamepads and touch
  going to scripts. Script errors go to the browser console. The settings
  and the game title are saved with the project.
- **Input actions:** **☰ → Input…** lists the actions scripts read by name (`input.pressed('jump')`,
  `input.vector('move')`): the built-in `horizontal`, `vertical` and `move`, which you can rebind, and your own
  buttons, axes and vectors. Add a control with ＋: *Press a key or button…* takes the next key, mouse button or
  gamepad control you press, or pick one from the list. They're saved in `project.json`.
- **Navigation:** **＋ Add → Navigation** adds a NavMesh Surface (its navmesh shows in the viewport while it's
  selected, baked again as the scene changes) and an agent; **+ Add…** on an object adds an agent or an obstacle.
- **Save data:** what a game saves (`save.set()`) while you play it in the editor stays in this browser, per project;
  **☰ → Clear Save Data** forgets it, to try the game as a first-time player.
- **Audio mixer:** **☰ → Audio Mixer…** sets up the project's buses: volume, mute, solo (while you listen) and a
  low-pass filter, heard at once in Play. An Audio Source picks its bus in the inspector.
- **UI:** **＋ Add → UI** adds a Button, Toggle, Slider, a Menu (buttons in a column under a Layout2D) or a Virtual
  Stick, in screen space. Drag them in the viewport (a menu by any of its buttons); with nothing selected, *UI height*
  sets the view height the UI is laid out for. In Play they take clicks, taps and the keyboard or gamepad focus.
- **Particles:** **＋ Add → Particle System** (or **+ Add… → Particle System** on an object) makes an emitter that
  previews in the viewport while you tune it; ↻ in its inspector section starts it over. Its shape is drawn when it's
  selected, and its icon picks it. In Play it starts by itself (*Play on start*) or from a script.
- **Environment:** with nothing selected, the inspector edits the sky,
  exposure, how far the sun's shadows reach (*Shadows to*) and in how many
  *Cascades*, and the grid.
- **Post processing:** the scene's *Post processing* section picks the
  *Antialiasing* (*msaa*: sharp geometry edges; *taa*: also smooths shimmering
  highlights and fine textures, slightly softer) and sets *Bloom* (0 is off), its
  *Threshold* (how bright light must be to glow) and *Scatter* (how far it spreads).
  The demo's glowing orb uses bloom.
- **Sky:** the *Sky* section picks a flat *color* (with the ambient light
  color), a *gradient* (top, horizon and ground colors and a sun that sits
  opposite the shadow-casting directional light), or an *image*: an
  equirectangular (2:1) panorama. Load one with **Load…** or drop a `.png`,
  `.jpg` or `.webp` on its own onto the viewport. Gradient and image skies light
  the scene too; *Sky light ×* sets how strongly. Topple uses a gradient sky.
- **Importing:** click **Import** or drop files onto the viewport. For
  multi-file assets, select or drop the `.gltf`/`.obj` *together with* its
  `.bin`, `.mtl` and texture files. Very large or very small models are rescaled
  to about 3 m and placed on the ground. Sound files (`.wav`, `.mp3`, `.ogg`,
  `.flac`, `.m4a`) become an object with an *Audio Source* playing them; for long
  music, turn on **Stream** in the sound's right-click menu in the Assets panel
  (saved in its `.meta`), so it isn't decoded whole into memory. A model
  with animations gets an *Animator* on its root that plays its first clip in
  Play mode; pick another *Clip* or change *Speed* and *Loop* there. *Root motion*
  makes a walk cycle move the object instead of its root bone (*Root bone*
  picks which one). A mesh with morph targets gets a *Morph Targets* section
  with a slider per target.
- **Timeline:** the **◷ Timeline** tab at the viewport's bottom right (or **◷** in the toolbar, or `T`) shows and hides the dope sheet for the selected object's
  animator (or its nearest ancestor's). **＋ Clip** makes a new `.anim` clip
  (and the animator, if there's none). Drag the ruler to scrub: the viewport
  shows the pose without running the scene, and saving keeps the objects as
  they were. With **● Rec** on, moving or editing anything under the animator
  keys it at the playhead (a first key also gets one at frame 0 with the old
  value). Double-click a property's row to key it, drag keys to move them,
  right-click for interpolation, and right-click the ruler to add labels and
  events (an event no script handles is marked red). The inspector marks the
  fields the animator's clips animate (red while recording). A model's clips are
  read-only until **Make editable** copies one into an `.anim`. `Ctrl+C` /
  `Ctrl+X` copy or cut the selected keys and `Ctrl+V` pastes them at the
  playhead, in the same clip or another. **◐ Onion** outlines the poses a few
  frames before (red) and after (blue) the playhead: 2D shapes and text, mesh
  boxes and skeleton bones. An
  image dropped without a model becomes the sky. Images and sounds are saved in
  the project like models, and so are textures loaded into a material.
- **Play mode:** behaviours (Rotator, Bobber, Orbiter, LightPulse, ColorCycle)
  and physics only run while playing. When you press Stop, every transform,
  light color/intensity, camera setting and rigid body velocity goes back to
  its value from before Play.
- **Cameras:** add one with **＋ Add → Camera**, then click **Align to view**
  in the inspector to give it the editor's current view. Cameras look along
  their local −Z axis. The visible camera with the highest *Priority* is the
  active one (ties go to the camera higher in the hierarchy). Play renders
  through it and hides the grid, helpers and gizmos. Press **🎥 Camera** to
  switch back to the editor camera during Play, or press `C` to look through
  the camera while editing. While you look through a scene camera, the
  viewport doesn't orbit or select. Stop restores camera settings that
  scripts changed.
- **2D shapes and text:** **＋ Add → 2D** creates a rectangle, ellipse,
  polygon or text standing in front of the view, or a *Screen Text (HUD)*
  label in the viewport's top-left corner. In world space, sizes are meters and
  the shape faces the object's +Z. In screen space, the position is in pixels
  from the chosen *Anchor* (+Y up) and the editor shows a pixel outline instead
  of the gizmo: click a HUD element to select it, then drag it to move it.
  Colors are display colors (like CSS), not affected by lighting. Higher
  *Order* draws on top. The Gem Rush score at the top of the screen is a
  `Text2D` that its `ScoreHud` script rewrites.
- **Sound:** **＋ Add → Audio Source** creates an object with an *Audio
  Source*, or pick **Audio Source** in an object's **+ Add…** menu. Its *Clip*
  is an imported sound or a synthesized effect (**Vary** makes a random
  variation, **▶** previews it). Sources play in Play mode: *Play on start*
  starts one with the scene, scripts call `play()` or `playOneShot()`.
  *Spatial* sources are heard from their object, at full volume up to *Min
  distance* and silent beyond *Max distance*. The toolbar's 🔊 mutes the editor.
  Browsers only allow sound after you've clicked or typed on the page.
- **Physics:** select an object and click **Add** in the inspector's *Rigid
  Body* section. The collider is fitted to the mesh (spheres get a sphere
  collider, flat meshes like planes become static slabs) and drawn in green.
  *Collider* switches the shape: a *capsule* (radius and height along Y), the
  mesh's *convex* hull, or its exact triangles (*mesh*, for static and
  kinematic level geometry; moving bodies get the hull). *Trigger* makes it
  report what passes through instead of pushing it, and *Layer* / *Collides
  with* choose what it meets. Add a *Joint* from the inspector's **+ Add…**
  menu: it connects the body to another object's (*Connected to*, a path) or
  to the world, and the selected object's anchor and axis are drawn in orange.
  A *Character Controller* (also from **+ Add…**) is for players and NPCs:
  scripts move it with `move()` instead of it being simulated. A *Water
  Volume* makes a box of water that dynamic bodies float in, and *Continuous
  (CCD)* keeps small, fast bodies from passing through thin walls.
  - **Dynamic** bodies fall and collide.
  - **Static** bodies never move.
  - **Kinematic** bodies follow their transform, for example when driven by a
    behaviour, and push dynamic bodies out of the way.
  
  Moving a dynamic body with the gizmo during Play teleports it and restarts
  it from rest. Gravity and solver iterations are in the scene settings.
  In the demo, press Play to drop the ball onto the crate stack.
- **Scripts:** the tabs at the top switch between the scene editor and the
  script editor. To start a script, pick **＋ New script…** in an object's
  *Behaviours* menu (or **＋ New** in the Scripts tab, then attach it from the
  menu). See [Behaviour scripts](#behaviour-scripts) below.

Objects are also reachable from the browser console as `engine` and `editor`,
for example `engine.scene.findByName('Sun').light.intensity = 5`.

## The assistant

**✦ AI** in the toolbar (`Ctrl+I`) opens a side panel where an AI model changes the open scene for you: "add a red
sphere that bounces", "light this like a sunset", "write a script that makes the player jump with Space". It works
through the same tools as the [MCP server](#mcp-server-for-coding-agents): it looks the scene up before changing it,
every value it sets is checked against the engine's own field lists, and scripts that don't compile are rejected.

- **Sign in** to the provider you use, on your own account: **Anthropic** (Claude), **OpenAI** or **Google Gemini**
  with an API key from their consoles, **OpenRouter** with its own sign-in page (no key to copy), or a **local or
  compatible server** (Ollama, LM Studio, vLLM, a gateway) by its URL. A key is checked by listing the account's
  models before it's kept, then stays in this browser (in `localStorage` with "Stay signed in", otherwise only for the
  session) and is only sent to that provider. Scripts of projects you play run in the same page, so only play
  projects you trust while signed in. Subscriptions such as Claude Pro or ChatGPT Plus can't be used: the providers
  don't let other apps sign in with them.
- **Changes show at once and are undoable**: each tool call is one step in the editor's undo history (`Ctrl+Z`), and
  **↶ Undo** under a reply takes back everything it did. Deleting objects or scripts asks first (an option in the
  account screen). Nothing is changed during Play.
- **Pictures:** with a model that sees images, the assistant can take a screenshot of the scene to check its work,
  and 📷 sends one with your next message.
- Replies stream in; the model's reasoning shows under **Thinking** where the provider sends it, and the tokens each
  reply used are under it. The model and (for Claude) the effort are picked under the message box or in the account
  screen (click the provider name in the panel's header). **New chat** starts over.

## Using the engine in code

```ts
import { CameraComponent, Engine, GameObject, Light, Material, RigidBody, Rotator, createCube, createPlane, createSphere, fitCollider, loadModelFromURL, quat, vec3 } from './engine';

const engine = await Engine.create(document.querySelector('canvas')!);

const cube = new GameObject('Cube');
cube.mesh = createCube(1);
cube.material = new Material('Red', { baseColor: [0.8, 0.1, 0.1, 1], roughness: 0.4 });
cube.transform.position = [0, 0.5, 0];
cube.addComponent(Rotator, { speedY: 90 }); // components: addComponent / getComponent / removeComponent
engine.scene.add(cube);

const sun = new GameObject('Sun');
sun.light = new Light('directional', [1, 0.95, 0.9], 2);
sun.light.castShadows = true;
sun.transform.setEulerDeg(-50, 30, 0); // lights shine along local -Z
engine.scene.add(sun);

const floor = new GameObject('Floor');
floor.mesh = createPlane(20);
floor.rigidBody = new RigidBody('static');
fitCollider(floor.rigidBody, floor.mesh); // plane -> 0.2 m slab below y = 0
engine.scene.add(floor);

const ball = new GameObject('Ball');
ball.mesh = createSphere(0.5);
ball.transform.position = [0, 4, 0];
ball.rigidBody = new RigidBody('dynamic', { shape: 'sphere', radius: 0.5, restitution: 0.6 });
engine.scene.add(ball);
// From a behaviour or anywhere else: ball.rigidBody.addImpulse([2, 0, 0]);

const cam = new GameObject('Main Camera');
cam.camera = new CameraComponent({ fovDeg: 50 }); // or { projection: 'orthographic', orthoSize: 5 }
cam.transform.position = [0, 4, 10];
cam.transform.rotation = quat.lookRotation(vec3.sub([0, 1, 0], cam.transform.position)); // cameras look along local -Z
engine.scene.add(cam); // the engine renders through scene.activeCamera(), or engine.camera when there is none

engine.scene.add(await loadModelFromURL('/models/lantern.glb'));
engine.setPlaying(true); // run behaviours and physics
engine.start();
```

Objects are composed from components (`MeshRenderer`, `Light`, `CameraComponent`,
`RigidBody`, behaviours); `obj.mesh`, `obj.light` and friends are shortcuts. See
[docs/scripting.md](docs/scripting.md) for the component, lifecycle, transform,
signal and `Time` APIs.

To add a built-in behaviour, subclass `Behaviour` in `src/engine/behaviours.ts`,
give it a `static readonly typeName` and register it in `BEHAVIOURS`. It then
shows up in the inspector's **Add…** menu, and its public number fields become
editable parameters automatically.

## Behaviour scripts

A script is a TypeScript file whose default export is a class extending
`Script`. It imports engine API from the `'messier'` module:

```ts
import { Script, vec3, type Vec3 } from 'messier';

export default class Hover extends Script {
  /** Public number fields are inspector parameters. */
  size = 0.8;
  speed = 0.2;
  private home: Vec3 = [0, 0, 0]; // private, protected and _-prefixed fields stay hidden

  start(): void {
    this.home = vec3.clone(this.object.transform.position);
  }

  update(dt: number, time: number): void {
    const a = time * this.speed * Math.PI * 2;
    this.object.transform.position = vec3.add(this.home, [Math.sin(a) * this.size, 0, Math.sin(a * 2) * this.size * 0.5]);
  }
}
```

- A script is a component (`Script` extends `Behaviour`). `this.object` is the
  `GameObject`, `this.transform` its transform, `this.scene` the `Scene` it's in
  (`query()`, `getGroup()`, `findByName()`, `activeCamera()`, `physics`…), and
  `this.find(name)` looks up another object. For example, a follow camera can move
  `this.find('Main Camera')` each frame, and `this.object.camera.fovDeg` changes a camera's zoom.
- Lifecycle hooks: `awake()`, `onEnable()`, `start()`, `fixedUpdate(fixedDt)`,
  `update(dt, time)`, `lateUpdate(dt)`, `onDisable()`, `onDestroy()`. They run
  only in Play, which runs a copy of the scene, so Stop undoes whatever scripts
  did. Scripts can create and destroy objects (`GameObject.instantiate`,
  `GameObject.destroy`), add components and use typed `Signal`s; see
  [docs/scripting.md](docs/scripting.md).
- Scripts import each other by file name: `import { clamp01 } from './MathUtil'`
  or `import Enemy from './Enemy'` (a script's default export is its class). A
  script without a default export is a module of shared code and isn't offered as
  a component. Changing a script recompiles the scripts that import it.
- Scripts compile while you type. Errors are underlined in the editor, listed
  under *Problems* and counted on the Scripts tab. Runtime errors are mapped
  back to the source line, and the throwing behaviour pauses until the script
  changes.
- A script that compiles replaces the class on every object using it, even
  during Play. Running instances keep their state (fields) and get the new
  methods.
- Inspector values are stored as overrides. Changing a field's default in code
  updates every object that hasn't overridden it.
- Scripts are part of the project: `scripts/<Name>.ts` in a project folder,
  written as you edit and reloaded when changed on disk.
  Download one with **⤓ Download**, or import `.ts` files with **Import** or by
  dropping them on the viewport.
- Types are erased, not checked: annotations, generics, `as`, `satisfies`, `!`,
  interfaces, type aliases, overloads, `declare` and modifiers are supported.
  Syntax that needs code generation (enums, namespaces, decorators,
  constructor parameter properties) is reported as an error. This is the same
  rule as Node's `--experimental-strip-types`.

### Input

`input` (from `'messier'`) holds the keyboard, the mouse, gamepads and touches. Keys are named by
[`KeyboardEvent.code`](https://developer.mozilla.org/docs/Web/API/UI_Events/Keyboard_event_code_values)
(`'KeyW'`, `'ArrowUp'`, `'Space'`, `'ShiftLeft'`…), so they stay in the same place on any keyboard layout; mouse
buttons (`'MouseLeft'`…) and gamepad controls (`'GamepadSouth'`, `'GamepadLeftStickUp'`…) are codes too. **Input
actions** name what the player does and bind it to keys, buttons and gamepad controls (**☰ → Input…**, saved in
`project.json`), so a script reads `'jump'` and works on a keyboard and a gamepad alike. `horizontal`, `vertical` and
`move` are built in: WASD, the arrow keys, the left stick and the D-pad.

```ts
import { Script, input } from 'messier';

export default class Player extends Script {
  speed = 3; // meters per second
  jump = 5;

  update(dt: number): void {
    // WASD, the arrow keys, the left stick or the D-pad: y up, never longer than 1, so diagonals aren't faster
    const [x, y] = input.vector('move');
    const z = -y; // forward is −Z

    const speed = input.isDown('ShiftLeft', 'GamepadLeftStickPress') ? this.speed * 2 : this.speed;
    const body = this.object.rigidBody;
    if (body?.type === 'dynamic') {
      // Set the velocity: moving a dynamic body's transform counts as a teleport.
      body.velocity = [x * speed, body.velocity[1], z * speed];
      // 'jump': an action the project defines (☰ → Input…), e.g. Space and the pad's A / ✕.
      if (input.pressed('jump')) body.velocity = [body.velocity[0], this.jump, body.velocity[2]];
      if (x || z) body.wake(); // a resting body sleeps and ignores velocity changes
    } else {
      const p = this.object.transform.position;
      this.object.transform.position = [p[0] + x * speed * dt, p[1], p[2] + z * speed * dt];
    }
  }
}
```

| Call | Returns |
| --- | --- |
| `input.isDown(...codes)` | `true` while any of the keys, buttons or actions is held |
| `input.pressed(...codes)` / `input.released(...codes)` | `true` for one frame after any of them went down / up (key repeat doesn't count) |
| `input.axis('horizontal' \| 'vertical' \| action)` | -1…1 (up is positive); keys give -1, 0 or 1, sticks anything between |
| `input.axis(negative, positive)` | the same for your own lists, e.g. `input.axis(['KeyQ'], ['KeyE'])` |
| `input.vector('move' \| action)` | `[x, y]`, y up, at most 1 long |
| `input.value(...codes)` | how far any of them is held, 0…1 (triggers and sticks are analog) |
| `input.gamepad(n)` / `input.gamepads` | one pad (`stick('left')`, `trigger('right')`, `rumble(…)`, its own `pressed`…) / all of them |
| `input.touches` | the fingers on the view: `id`, `position`, `start`, `delta`, `began`, `ended` |

See [docs/scripting.md](docs/scripting.md#input) for the mouse, pointer lock, every gamepad code and rebinding.

While playing, the viewport has the keyboard: plain keys go to scripts
instead of the editor's shortcuts (so `W` doesn't switch the gizmo), and
**Esc** stops Play. Ctrl shortcuts and right-drag fly still work, and typing
in an inspector field or the code editor never reaches the game. Key state is
cleared on Play, Stop and when the window loses focus. Outside the editor,
forward events yourself with `input.keyDown(e.code)` / `input.keyUp(e.code)`, and hand `input.gamepadSource` the
gamepads (`src/inputBinding.ts` does both for built games).

### Scripts from code

From code, scripts are assets in `scene.scripts`:

```ts
import { ScriptAsset } from './engine';

const hover = engine.scene.scripts.add(new ScriptAsset('Hover', source));
hover.compile(); // false on errors; see hover.diagnostics
obj.attachComponent(hover.create({ speed: 0.5 })); // a Script component, with optional overrides
```

## The command line

`messier` works on a project folder without the editor, for CI, for scripts and for coding agents. It runs from this
repository: `node scripts/messier.mjs <command>` (or `npm run messier -- <command>`); `folder` defaults to the current
directory.

| Command | What it does |
| --- | --- |
| `new <folder> [--name N] [--template starter\|empty]` | Creates a project: a `Main` scene (camera, sun, ground and a cube; or just a camera and a sun), the script types for code editors, and an `AGENTS.md` for coding agents |
| `check [folder] [--json] [--no-typecheck]` | Opens the project without changing it and reports what's wrong (below) |
| `info [folder] [--json]` | Scenes (which starts, which are in the build), scripts and their status, assets, the build title |
| `run [folder] [--scene S] [--seconds N \| --frames N] [--input steps.json] [--watch path]… [--seed N] [--save data.json] [--json]` | Plays a scene headlessly and reports script errors, console output, where objects ended up and the save data |
| `screenshot [folder] [--scene S] [--out shot.png] [--width W --height H] [--seconds N] [--input steps.json]` | Renders a scene through its camera into a PNG, after playing it for `--seconds` |
| `build [folder] [--out Game.zip\|game.html]` | Builds the game as **Build** does: one `index.html` with the runtime and the build scenes, zipped, or the bare page |
| `tool [folder] <name> ['{json}']`, `tool --list` | Runs one of the MCP server's tools, e.g. `messier tool . set_transform '{"object": "Cube", "position": [0, 2, 0]}'` |
| `mcp [folder]` | The MCP server for coding agents (below) |

Exit codes: 0 when all is well, 1 when problems were found (a failed check, a script that threw during `run`, a tool
error), 2 for bad usage or a folder that isn't a project.

**`check`** opens a project folder the way the editor does, without changing it, and reports what's wrong: files and
assets that don't load, scripts that don't compile or type-check, scenes that load with warnings (a missing script or
prefab, say), build settings that point at missing scenes, input actions bound to controls that don't exist and NavMesh
Agents with no NavMesh Surface of their type to walk on. Images
and sounds are checked for being there, not decoded.

```sh
npm run messier -- check examples/Outpost          # one problem per line: file:line:col severity: message
npm run messier -- check path/to/project --json    # the same report as JSON
npm run messier -- check . --no-typecheck          # skip type-checking (compile errors are still reported)
```

**`run`** plays a scene through the same phases as the editor's Play (fixed steps and physics, update, tweens and
timers, animators, late update), without rendering. `Math.random` is seeded (`--seed`, default 1), so a run with the
same input plays the same way. Scripts can load other scenes of the build, and read the project's input actions. Save
data starts empty, or as the JSON object `--save` names (`{ "best": 1200 }`), and the report shows what it holds at the
end. `--input` is a JSON list of
steps, by frame or time, that press and release keys and buttons (`KeyboardEvent.code` names, `MouseLeft`,
`MouseRight`…, and gamepad controls such as `GamepadSouth`, pressed on a stand-in gamepad), move the mouse, push the
gamepad's sticks (`[x, y]`, y up) and triggers, and touch the screen. Pointer and touch positions are CSS pixels in a
1280 × 720 view, where screen-space UI takes the clicks and taps that land on its widgets:

```json
[
  { "time": 0, "down": ["KeyD"] },
  { "time": 1.5, "up": ["KeyD"], "down": ["Space"] },
  { "frame": 91, "up": ["Space"], "mouse": { "dx": 40, "dy": 0 } },
  { "time": 2, "sticks": { "left": [0, 1] }, "triggers": { "right": 1 }, "down": ["GamepadSouth"] },
  { "time": 3, "touches": [{ "id": 1, "x": 100, "y": 200, "phase": "start" }] },
  { "time": 3.1, "touches": [{ "id": 1, "phase": "end" }] }
]
```

**`screenshot`** renders with the engine's renderer on WebGPU for Node (Dawn), so it needs a GPU and the `webgpu`
package: `npm install webgpu`, or the one in `tests/` after `cd tests && npm install`. On NixOS, run it inside
`nix develop .#tests`, which provides the Vulkan loader. Node can't decode images, so textures other than PNGs show
plain white, and 2D text isn't drawn.

### MCP server for coding agents

`messier mcp <folder>` serves a project over the [Model Context Protocol](https://modelcontextprotocol.io) (JSON-RPC on
stdin and stdout), so agents such as Claude Code or Cursor read and edit scenes through validated tools instead of
editing scene JSON by hand. For Claude Code:

```sh
claude mcp add messier -- node /path/to/messier-engine/scripts/messier.mjs mcp /path/to/MyGame
```

Other clients take the same command in their configuration (`"command": "node"`, `"args": ["…/scripts/messier.mjs",
"mcp", "/path/to/MyGame"]`). The tools:

- **Look:** `get_project`, `get_scene` (settings and objects, by path like `Player/Body` or id like `#12`),
  `get_objects` (every component's fields), `find_objects`, `list_assets`, `read_script`, `get_input_actions`,
  `get_audio_buses`, `check_project`, `bake_nav_mesh` (what's walkable), `find_path` (where an agent would walk).
- **Change:** `create_object`, `place_asset` (models, prefabs, sounds), `duplicate_objects`, `delete_objects`,
  `update_object` (rename, show/hide, reparent), `set_transform`, `set_mesh`, a `set_…` tool per component (material,
  light, camera, rigid body, joint, character controller, water volume, particle system, 2D shape, 2D text, button,
  toggle, slider, virtual stick, layout 2D, scene streamer, audio source, animator, NavMesh surface, agent and obstacle),
  `remove_component`, `add_behaviour` / `update_behaviour` / `remove_behaviour`, `set_scene_settings` (sky, ambient,
  post-processing, gravity), `write_script` / `delete_script`, `create_scene`, `set_input_action` /
  `remove_input_action` (the project's input actions), `set_audio_bus` / `remove_audio_bus` (its mixer).
- **Try:** `run_scene` (as `messier run`), `screenshot` (the image itself, when a GPU is available), `build_game`.

Scene tools take a `scene` (its name; default the start scene) and save the scene file after each change, which an
editor with the folder open picks up. A value of the wrong type or a field that doesn't exist is refused with what was
wrong, and a call that fails changes nothing; a script that doesn't compile is not written. A scene that loaded
without some of its references (a deleted script, a missing model) isn't saved over unless the tool gets `force: true`,
since saving would drop them. Files changed outside the server are read again before the next call.

**With the editor open.** While `messier mcp` runs, an editor that has the same project folder open connects to it on
its own: the server writes its port and a random token to `.messier/bridge.json` (left out of git with the rest of
`.messier/`), and the editor reads it from the folder. Scene tools on the scene the editor shows then run in the editor:
the change shows at once and is a step in the editor's undo history, named after the agent ("Claude Code: set transform
Cube"). Everything else (other scenes, `run_scene`, `check_project`, builds) runs on the files, after the editor wrote
what it had. A **● MCP** chip in the toolbar shows the connection and the last changes, and its menu disconnects.
Changes are refused during Play, as the assistant's are. The server only listens on `127.0.0.1`; to reach an editor on
another machine, tunnel the port (`ssh -L`). `messier mcp --no-bridge` works on the files only.

## Project layout

```
flake.nix               Nix: dev shell, `nix run` dev server, static build, `.#serve`, `.#tests` shell
index.html              Editor shell (toolbar, panels, canvas)
src/main.ts             Entry point: creates the engine and editor, restores the autosave or builds the demo project
src/demoProject.ts      The demo project: Main, the showcase scenes, scripts, sample models, build order
src/demo.ts             Demo scene content
src/demos/              Showcase games (Arcade, Neon Run, Topple, Starfall)
docs/scripting.md       Scripting API: components, lifecycle, transform, signals, Time
src/engine/             The engine (no DOM dependencies except the canvas)
  engine.ts             Main loop: fixed steps → update → animators → lateUpdate → matrices → render → destroys; active scene
  input.ts              Keyboard, mouse, gamepad and touch state for scripts (isDown / pressed / axis / vector); the host
                        forwards events (src/inputBinding.ts) and hands it the gamepads
  gamepad.ts inputActions.ts  Gamepads in the standard layout; input actions (built-in and project.json's) and control codes
  audio.ts              Web Audio output (voices, listener, mute); the host calls audio.resume() on a gesture
  audioBus.ts           Mixer buses (volume, mute, solo, low-pass, fades) and the project's bus settings
  audioSource.ts        AudioSource component and its per-frame lifecycle; audioClip.ts: AudioClip (+ ClipRef)
  sfx.ts                Sound-effect synthesizer (SfxParams, SFX_PRESETS, renderSfx)
  sky.ts                Sky settings (color / gradient / image) of a scene; postProcessing.ts: antialiasing, bloom
  scripting.ts          Script component, ScriptAsset (compile, diagnostics, in-place hot reload)
  typescript.ts         Tokenizer + position-preserving TypeScript type stripper
  renderer.ts           WebGPU device, pipelines, the frame's passes (shadows, main HDR, TAA, bloom, tonemap, overlay), uploads
  environment.ts        The sky baked for image-based lighting (specular and irradiance cubes, BRDF table)
  shadows.ts            Shadow cascades and point/spot light shadow views
  frameGraph.ts         Frame graph: pass ordering and culling, pooled transient textures, store ops
  pipelines.ts          Mesh pipeline variants: key from pass, material, mesh and target; cache; prewarming
  culling.ts            Frustum planes and box tests; batching.ts: culled, instanced draw lists (DrawList)
  profiler.ts           Frame profiler: nested CPU sections, GPU pass times; gpuTimer.ts: timestamp queries per pass
  shaders/*.wgsl        common (frame structs, sky lookup), meshData (material, object), mesh (PBR), sky, tonemap
                        (bloom + exposure + ACES), taa (temporal resolve), bloom (prefilter, down/upsample), shadow (opaque
                        and alpha-tested), grid, overlay, mipmap, shape2d (2D + SDF text), particles and particleSim
                        (particle quads; the compute pass that spawns and moves them)
  scene.ts              GameObject (components, groups, destroy/instantiate), Scene (registry, lifecycle)
  transform.ts          Transform: hierarchy, cached local/world matrices, world-space helpers
  component.ts          Component base class; meshRenderer.ts: MeshRenderer
  skin.ts               Skins (joints, weights, inverse bind matrices), joint palettes and posed bounds, name paths
  morph.ts              Morph targets (blend shapes) and the frame's delta and weight buffers
  animation.ts          AnimationClip (keyframe channels, labels, events, sampling)
  animatedFields.ts     What channels can animate besides transforms (fields, script parameters)
  animFile.ts           .anim assets: one clip per JSON file
  animator.ts           Animator: crossfades, layers (masks, additive), state machines, blend trees
  behaviours.ts         Behaviour (lifecycle hooks) and the built-in behaviours
  signal.ts time.ts     Typed signals; Time (frame timing, fixed-step accumulator)
  tween.ts              Tweens (easings, repeats, yoyo) and timers, owned by behaviours; updateTweens()
  saveData.ts           Save data (save.get/set), stored where the host says (localStorage in browsers)
  camera.ts             Camera (the view the renderer draws from) and CameraComponent (scene cameras)
  mesh.ts material.ts light.ts primitives.ts
  physics.ts            RigidBody component, colliders, the Rapier world each scene keeps in sync
  overlay.ts            Immediate-mode helper geometry (gizmos, icons, boxes)
  shapes2d.ts           Shape2D / Text2D components (world or screen space)
  gameUI.ts             UI widgets (Button, Toggle, Slider, VirtualStick), Layout2D, and the ui system: pointers, touches, focus
  sceneManager.ts       Loading scenes of the build: switching, progress, preloading, additive loads; streaming.ts: SceneStreamer
  navmesh.ts            Navmesh baking (voxels, filters, erosion, rectangles) and queries (A*, funnel, raycasts, moves)
  navigation.ts         NavMeshSurface, NavMeshAgent (steering, avoidance), NavMeshObstacle, scene.navigation
  particles.ts          ParticleSystem component: emission (rate, bursts, cycles) and updateParticles(); the GPU half is
                        particleRenderer.ts (ring buffers, the simulation pass, drawing after transparent meshes)
  draw2d.ts             2D tessellation (fill, stroke, ear clipping, glyph quads) and the draw2d immediate API
  font.ts               SDF glyph atlas (rasterize, distance transform, shelf packing) and text layout
  raycast.ts            Ray/AABB/triangle/sphere tests, scene picking, world bounds
  math.ts               vec3 / quat / mat4 (column-major), color helpers
  loaders/              glTF 2.0 / GLB, OBJ + MTL, resource resolvers, model assets
  serialize.ts          Scene <-> JSON (SceneData); meshes and textures as ResourceRefs; prefab instances
  prefab.ts             Prefab files, expanding instances and diffing them against their prefab
  sceneFormat.ts        Scene/prefab format version and the migrations that upgrade older files
  project.ts            Project (scenes, scripts, assets, build settings), its packed form (builds), ProjectResources
  projectFolder.ts      The project folder format: FolderIO, .meta ids, load/write, change detection
  sceneManager.ts       sceneManager: loadScene() by name or build index, for built games and editor Play
src/player.ts           Runtime of built games: boots the project embedded in the exported page
src/editor/             Editor UI (plain DOM, no framework)
  editor.ts             Input, selection, commands, play mode, import, overlay, Scene/Scripts tabs
  project.ts            ProjectManager: folder and browser projects, scenes, saving, applying folder changes
  folderIO.ts folderSync.ts  Directory handles as FolderIO; watching a project folder for outside changes
  assets.ts             The Assets panel
  thumbnails.ts         Asset previews (offscreen renders, scaled images, waveforms, clip curves)
  resize.ts             Drag handles on panel edges (sizes kept as CSS variables on #app)
  build.ts              Build Settings dialog (the exported page is src/gamePage.ts, the .zip writer src/zip.ts)
  inputDialog.ts        ☰ → Input…: the project's input actions, bound by pressing a control or picking one
  mixerDialog.ts        ☰ → Audio Mixer…: the project's buses
  assistant/            The assistant: panel, provider clients (anthropic, openai, gemini; llm.ts), sign-in (accounts.ts),
                        the conversation loop (agent.ts), the tools on the editor's scene (editorHost.ts)
  scriptsView.ts        Scripts tab: script list, problems, usages, reference
  codeEditor.ts         Textarea-over-highlight code editor (indent, comments, error markers)
  gizmo.ts              Move/rotate/scale manipulator (picking + dragging + drawing)
  timeline.ts clipEditing.ts  Timeline panel (dope sheet, preview, record mode) and its clip edits
  onionSkin.ts          Timeline ghosts: outlines of the poses around the playhead
  hierarchy.ts inspector.ts ui.ts history.ts orbitControls.ts editor.css
public/oauth-callback.html  Where OpenRouter's sign-in returns to; it hands the code to the editor's window
public/models/          Sample assets (lantern.glb, icosahedron.obj/.mtl, material-lab.glb, tentacle.glb, blob.glb, outpost.glb)
src/materialLab/        The Material Lab example project's scenes and scripts
examples/Demo/          The demo project as a project folder, its own git repository (npm run generate:demo; ignored)
examples/MaterialLab/   The Material Lab project folder, its own git repository (npm run generate:materials; ignored)
src/twilightHeist/      The Twilight Heist example project (a stealth game showing shadows and transparency)
examples/TwilightHeist/ The Twilight Heist project folder, its own git repository (npm run generate:heist; ignored)
src/aquarium/           The Aquarium example project (a reef whose creatures show off the animation system)
examples/Aquarium/      The Aquarium project folder, its own git repository (npm run generate:aquarium; ignored)
src/waterworks/         The Waterworks example project (a physics platformer: controller, joints, water, CCD…)
examples/Waterworks/    The Waterworks project folder, its own git repository (npm run generate:waterworks; ignored)
src/agent/              Agent tools shared by the assistant and the MCP server: tools.ts (with a ChangeSet per call, changes.ts),
                        fields.ts (what each component's set_… tool takes), describe.ts (object paths, scene descriptions), schema.ts,
                        inputTools.ts, audioTools.ts, navigationTools.ts (project input actions, mixer buses, navmesh checks)
src/cli/                The `messier` command line's engine-side logic: check, session (a project folder for agents), mcp,
                        run (headless plays), screenshot (+ png.ts), build, newProject; scripts/messier.mjs runs it
src/outpost/           The Outpost example project (a first-person shooter built from an imported kit and prefabs)
examples/Outpost/       The Outpost project folder, its own git repository (npm run generate:outpost; ignored)
CHANGELOG.md            Changes per version; npm run release -- <patch|minor|major> cuts a version
scripts/                messier.mjs (the `messier` command line), messier-types.mjs + types-plugin.mjs (messier.d.ts for project folders),
                        generate-sample-glb.mjs (regenerates lantern.glb), generate-material-glb.mjs
                        (material-lab.glb), generate-outpost-glb.mjs (outpost.glb), glb.mjs (their PNG/GLB writer), release.mjs, generate-demo-project.mjs
                        generate-material-lab.mjs and generate-twilight-heist.mjs (regenerate the examples/ folders, through
                        example-project.mjs), mangle-props.mjs (release build),
                        player-plugin.mjs (bundles src/player.ts into messier-player.js for builds)
tests/                  Unit tests and optional GPU smoke tests (separate package.json)
```

## Tests

The app itself only needs `npm run typecheck` / `npm run build`. `tests/` has
unit tests that need only Node, and smoke tests that exercise the real GPU:

- **`test:unit`** bundles `tests/unit/*.test.ts` with esbuild and runs them under
  Node: signals, `Time`'s fixed-step accumulator, transforms, the component
  registry, the behaviour lifecycle (order, activation, destroy during update…),
  scripts, 2D tessellation, text layout and the distance field, and the docs
  example. `node unit/run.mjs lifecycle` runs one file.

- **`test:render`** runs the engine under Node with Dawn (the `webgpu` npm
  package). It checks the math, loaders, picking, gizmo and physics logic,
  compares the type stripper's output with esbuild on a snippet corpus and on
  the repo's own sources, runs behaviour scripts (errors, hot reload), checks that
  rendering the demo scene (with 2D shapes, a HUD and stand-in glyphs, since Node
  can't rasterize fonts) produces no WebGPU validation errors, and writes
  `tests/.out/frame.png`.
- **`test:ui`** starts Vite and drives the editor in headless Chromium:
  selection, gizmo drag, undo/redo, inspector edits, the Add menu,
  duplicate/delete, Play/Stop, drill-down picking, re-parenting, 2D text
  (inspector edits, dragging and picking a HUD label), and the
  Scripts tab (creating, editing, error markers, undo, running and deleting
  scripts). It also fails on any console error.

```sh
nix develop .#tests          # provides Chromium + the Vulkan loader for Dawn
npm install                  # app deps (needed by test:ui)
cd tests && npm install && npm test
```

The tests need a working Vulkan driver. On NixOS that means
`hardware.graphics.enable = true`.

## Supported formats and limitations

- **glTF 2.0:** node hierarchy, TRS or matrix transforms, triangle primitives,
  indexed and non-indexed geometry, normalized/sparse accessors,
  metallic-roughness factors, base color, normal, metallic-roughness, occlusion and
  emissive textures (first UV set), emissive (plus
  `KHR_materials_emissive_strength`), alpha mask, double-sided,
  `KHR_materials_unlit`, `KHR_lights_punctual`, cameras, skins (four joints per
  vertex), morph targets (position and normal offsets, `extras.targetNames`) and
  animations of translation, rotation, scale and morph weights. **Not supported:**
  morphed tangents and UVs, stored tangents (normal maps derive them per pixel),
  a second UV set, texture transforms, Draco/meshopt/Basis compression (the loader reports a
  clear error).
- **OBJ/MTL:** `v/vt/vn/f` (polygons are fan-triangulated, negative indices
  allowed), `o`/`g`/`usemtl` groups, `Kd`, `Ke`, `Ns`, `d`/`Tr`, `Pm`/`Pr`,
  `map_Kd`, `map_Ke` and normal maps (`norm`, or `map_Bump`/`bump` as Blender writes
  them, with `-bm` as the scale).
- **Rendering:** blended materials are sorted per object, not per triangle, so
  intersecting or self-overlapping transparent meshes can draw in the wrong
  order, and they cast no shadows. Shadows from one directional light, and from
  at most twelve spot lights or two point lights at a time. Image-based lighting
  comes from the sky only: reflections don't show other objects, and a flat
  *color* sky lights with a simple gradient instead.
- **2D:** text uses the browser's fonts through an `OffscreenCanvas`, without
  kerning or right-to-left shaping. 2D shapes aren't lit, don't cast shadows
  and don't collide. Text outlines reach about 0.15 × the font size.
- **Physics:** one collider per body (no compound colliders), and a moving
  body's mesh collider is its convex hull. Only objects with a rigid body collide; use a static body for
  scenery. Water volumes are level boxes, and bodies float as eight parts of
  their collider's box (a sphere or a hull floats roughly). A slider joint's two bodies must
  start turned the same way. Rapier's WebAssembly adds about 4.5 MB (1.8 MB
  gzipped) to the editor and to every built game.
- **Skies:** panoramas are 8-bit images (no `.hdr`/`.exr`), so *Brightness*
  stands in for real sky radiance. Nothing occludes the sky light, so it
  reaches inside closed rooms too.
- **Audio:** no reverb or doppler; the only effect is a bus's low-pass filter.
  Sound files are decoded whole into memory unless they stream (**Stream**). A
  streamed sound may start a moment late while it buffers, can't be played
  faster than 16× or slower than 1/16×, and its length is 0 until the browser
  has read the file's header. Up to 32 sounds play at once; another
  one-shot replaces the oldest. Sound is silent until the first click or key
  press on the page, as browsers require.
- **Scripts:** the Scripts tab has no type checking or autocompletion (open the
  project folder in an editor such as VS Code for that, or run `messier check`).
  Scripts run on the main thread, so an infinite loop freezes the page. Scripts
  import only from `'messier'` and from each other (`'./Name'`): no npm packages.
  Two scripts can't import values from each other (a cycle); one side can only
  import types (`import type`). An imported `let` that the exporting script
  reassigns later keeps the value it had when the importer compiled.
- **Editor:** material and light edits aren't part of undo.

## License

From version 0.5.0, Messier is licensed under the
[PolyForm Shield License 1.0.0](LICENSE), with
[additional permissions](LICENSE-EXCEPTIONS.md) for what you make with it:

- **You may** use, study, modify and share Messier, and make games with it
  and sell them, without royalties and without having to include the license
  in your games.
- **You may not** sell or offer Messier itself, or a product that competes
  with it (another game engine or game-making tool built from it).
- Your scenes, scripts, assets and builds are yours.

Versions up to and including 0.4.0 were released under the MIT License, and
copies of them remain available under it.
