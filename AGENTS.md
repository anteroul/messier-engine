# AGENTS.md

Guidance for AI coding agents (and humans) working on Messier Engine. Read
`README.md` for the user-facing overview; the user documentation (editor guide, command line, formats) is the GitHub
wiki, a separate repository (`messier-engine.wiki`, checked out next to this one). This file covers the invariants
and workflows you need before changing code.

## Environment

- The primary dev environment is NixOS. Node isn't installed globally, so
  use the flake:
  - `nix develop` gives a shell with node 22 / npm.
  - `nix shell nixpkgs#nodejs_22 -c <cmd>` runs a one-off command.
- Run all commands from the repo root.
- If the directory isn't a git repo, every `nix` command copies the whole tree
  (including `node_modules`) into the store. Prefer `git init` + tracked files.
  When using `path:.` flake refs, expect that copy.

## Verify every change

Run these, in order of cost. Don't claim something works without running the
relevant ones.

1. `npm run typecheck`: strict TS, `noUnusedLocals`/`noUnusedParameters` are on.
2. `npm run build`: typecheck plus Vite production build.
3. Tests (`npm test` runs all three; the GPU ones need a Vulkan-capable GPU):
   ```sh
   nix develop .#tests -c sh -c 'cd tests && npm install && npm test'
   ```
   - `test:unit` (Node only, fast) covers signals, Time, transforms, the component
     registry, the behaviour lifecycle and scripts. Add tests here for engine logic
     that doesn't need the GPU. `node unit/run.mjs <name>` runs one file.
   - `test:render` (Dawn under Node) catches WGSL compile errors, pipeline or
     bind-group validation errors, and math/loader/picking regressions. It
     writes `tests/.out/frame.png`. **Look at it** after renderer or shader
     changes.
   - `test:ui` (puppeteer + headless Chromium) checks editor interactions and
     fails on any console error or warning. Screenshots go to `tests/.out/ui-*.png`.
     `node ui/run.mjs <name>` runs one file (`ui`, `assistant`, `bridge`); run them side by side by giving each its own
     `UI_TEST_PORT` and `MOCK_LLM_PORT`.
4. If you changed npm dependencies in the root `package.json`, also run
   `nix run nixpkgs#prefetch-npm-deps -- package-lock.json`, put the result in
   `npmDepsHash` in `flake.nix`, then run `nix build path:.`. The `tests/`
   package has its own lockfile and isn't part of the Nix build.

## Architecture in one screen

```
Engine.step(dt)                         src/engine/engine.ts
  input.beginFrame()                    gamepads are polled
  layoutUI(scene); (playing) updateUI   Layout2D places children; the UI takes its share of the input first
  (playing) Time.beginFrame → N × scene.fixedUpdate (behaviours, then physics)
            scene.updateBehaviours → updateTweens → updateNavigation → updateAnimators → scene.lateUpdate → updateStreaming
  updateParticles(scene, dt)            emitters queue their steps (game time in Play, real time in the editor)
  input.endFrame(); scene.updateMatrices()
  overlay.begin(); beforeRender hooks   editor builds gizmo/icons into OverlayBuilder
  renderer.render(scene, camera, …)     uploads, then a frame graph: shadow cascades, light shadows, particles, light clustering → main (meshes, sky, particles; HDR MSAA) → tonemap →
                                        overlay (grid, world 2D, overlay, HUD), compiled and executed in one encoder
  afterRender hooks                     editor reads RenderStats
  draw2d.clear(); scene.processDestroyed()  immediate 2D layer reset; deferred destroys (onDisable → onDestroy → detach)
```

- **Scene graph** (`scene.ts`, `transform.ts`, `component.ts`): Unity-style
  composition, not ECS. A `GameObject` has one `Transform` (which owns the
  hierarchy) and a list of `Component`s. `obj.mesh`/`material`/`castShadows`
  (→ `MeshRenderer`), `light`, `camera` and `rigidBody` are shortcuts over the
  first component of that kind, so most code still reads like plain fields.
  The scene's top-level objects are children of the invisible `scene.root`.
  `Scene.query(Type)` lists *live* components (enabled, object active in the
  hierarchy, in that scene; subclasses included). It's kept current by
  `Component._sync()`, which runs on every enable, activation, reparent or destroy
  change. The renderer, physics and `activeCamera()` iterate it. `visible` is an
  alias of `activeSelf`, so inactive objects aren't drawn and their components
  don't run.
- **Transforms** cache local/world/normal matrices and compute them lazily.
  Each transform remembers the local values it baked and its parent's world
  version, so in-place edits (`position[1] = y`) are noticed. `worldMatrix` is
  always current, even mid-frame, and `Scene.updateMatrices()` syncs everything
  top-down once a frame. The world-space helpers live on `Transform`
  (`worldPosition`, `setParent(p, keepWorld)`, `lookAt`…), and `GameObject`
  keeps delegating shortcuts.
- **Cameras** (`camera.ts`): `Camera` is the view the renderer draws from
  (look-at, perspective or orthographic, always reversed-Z). `engine.camera` is
  the free view the editor drives. A `CameraComponent` (`GameObject.camera`)
  holds lens settings and fills a `Camera` from its owner's world matrix with
  `applyTo()`, looking along local −Z. When `engine.useSceneCamera` is set
  (the default; the editor turns it on in Play, with `C` or in its 2D view), `Engine.step`
  renders through `scene.activeCamera()`, which is the visible camera with the
  highest priority. It also exposes that camera as `engine.viewObject` and
  skips the grid. The editor then skips its overlay and ignores viewport
  pointer input, because picking and gizmos use `engine.camera`, except in its 2D view (`Editor.view2D`, the `2`
  key), which picks and drags screen-space UI only and outlines it (`buildOverlay2D`). `engine.showScreen2D` turns
  screen-space 2D on and off: the editor's 3D view hides it, so the UI doesn't cover the world or catch its clicks;
  the 2D view, the camera view and Play show it. The 2D view and Play can letterbox the canvas to a screen shape
  (`screenShape`, sized in CSS pixels by `applyScreenShape()`).
- **Behaviours** (`behaviours.ts`): `Behaviour` is a component with Unity's
  lifecycle hooks. They only run while the scene runs (`Scene.setRunning`, set by
  `Engine.setPlaying`). Dispatch lists hold started, enabled behaviours whose
  class overrides the hook. Changes during a dispatch are safe: loops are bounded,
  removals become nulls, and the lists are compacted afterwards.
  `GameObject.destroy` in a running scene marks the target at once and tears it
  down in `processDestroyed`. Lifecycle state lives in `_`-prefixed fields that
  `Behaviour._sync()` manages; don't set them elsewhere. Hooks may be `async`: whoever calls one (`_invoke`, the
  physics `notify`, animation events, timers) passes a returned promise's rejection to `_fail`, so an error after an
  `await` is reported like any other.
- **Tweens, timers, save data** (`tween.ts`, `saveData.ts`): `tween()`, `after()` and `every()` (and a behaviour's
  `this.tween/after/every`, owned by it) go into two module lists that `updateTweens()` advances while playing, on
  game or unscaled time. Each frame an owner is *live* (advance), *waiting* (not in a scene yet, inactive, disabled,
  or a behaviour paused by an error) or *gone* (destroyed, detached, or its scene stopped running: a scene switch or
  Stop): gone ones are dropped *without resolving*, so code awaiting them stops like a coroutine. `clearTweens()`
  (Play stopping, `messier run`) drops everything; it bumps a generation so an update a callback cleared ends there.
  Tweens write lists into the target's own arrays, then assign them back (setters run); a transform's `rotation`
  slerps. `save` (a `SaveData`) never touches browser storage itself: the host calls `setStorage(storage,
  namespace)` (the player: `localStorage` by the game's title, since itch.io and the like change the path with each
  upload; the editor: `editor/<project name>`, cleared by ☰ → Clear Save Data; `messier run`: memory, seeded from
  `--save`). A refused write moves the values to memory with one warning.
- **Navigation** (`navmesh.ts`, `navigation.ts`): `bakeNavMesh()` is Recast's pipeline in plain TypeScript (rasterize
  triangles into span columns, filter low obstacles, ledges and low ceilings, compact cells with 4-way connections,
  carve obstacles, erode by the radius with a chamfer distance field, drop small islands), then cuts the walkable
  cells into rectangles with portals between them; paths are A* over rectangles (through portal midpoints) plus the
  funnel algorithm. `NavMeshData` is immutable and keeps the compact field, so `carve()` (an obstacle moved) redoes
  only the walkable part, keeping cell numbers (`sharesCellsWith()`); a new bake renumbers them. Heights come from the
  surface at each cell's center, interpolated between connected cells. A `NavMeshSurface` bakes from what stands still
  (`forEachInput()`: active meshes, or static colliders, minus agents, characters, non-static bodies and obstacles) and
  hashes those inputs (`inputSignature()`, meshes by identity, matrices rounded): `_ready()` bakes when stale, every
  call outside Play and once in Play, and `clone()` shares the bake, so the play copy of an unchanged scene reuses the
  editor's preview. `updateNavigation()` (after the tweens, and in `messier run`) re-carves at most every 0.25 s and
  moves agents: steer to the next corner (braking by √(2·a·d)), choose a velocity by sampling around the desired one
  against time-to-collision with neighbours (Detour-like, reciprocal by priority), move with `moveAlong()` (slides
  along edges), push overlaps apart, then write the object (`_written` notices moves by others) and turn local −Z
  toward the velocity. `scene.navigation` answers queries per agent type. The editor bakes a selected surface for the
  preview (`navPreview()`, a few times a second, not mid-drag) and draws `debugGeometry()`.
- **Physics** (`physics.ts`): the `RigidBody` component plus `scene.physics`
  (`PhysicsWorld`), simulated by [Rapier](https://rapier.rs) (`@dimforge/rapier3d-simd-compat`, its WebAssembly
  inlined as base64). Colliders are a box, sphere or capsule from the body's own sizes, or the convex hull or
  triangles of the object's mesh (`MESH_SHAPES`; a dynamic body's `mesh` is its hull), built by `colliderDesc()`, and
  the collider's cache key includes the mesh (`meshKey()`). Every collider reports collision events; after each step the
  world turns them into `onCollisionEnter/Exit` and `onTriggerEnter/Exit` calls on both objects' behaviours, keeping
  the touching pairs itself (`_pairs`, by body) so a body that leaves or gets a new collider ends its pairs with exits.
  Layers are Rapier interaction groups (`collisionGroups()`). `Joint`s (`joint.ts`) are built in `syncJoints()` after
  the bodies, anchored at the bodies' current poses (a joint to the world gets a fixed anchor body); a change of type,
  bodies or anchors rebuilds one, limits and motors update in place. Rapier measures the second body against the
  first, so motor speeds and limits are mirrored, and a motor is only configured when it has force (a zero-velocity
  motor with no force cap locks the joint). A `CharacterController` (`characterController.ts`) is a kinematic body with
  an upright capsule and a Rapier `KinematicCharacterController`; `move()` runs between steps
  (`PhysicsWorld.moveCharacter()`), moving the body and the object at once, so it works from `update`. Rapier's scene
  queries (controller moves, `raycast()`) see the broad phase of the last step: `prepare()` brings the world up to date
  without stepping (`h = 0`, which leaves forces for the step) when a character moves before the first step, and
  `move()` then holds still until that first step (`_stepped`), since the controller can't see colliders before it.
  Rapier's snap-to-ground is off (it can push the capsule into the ground, which then sinks): `moveCharacter()`
  snaps with a probe move down that it keeps only if it finds ground, without pushing bodies. A move that goes up
  is never grounded (Rapier's tolerance would ground a 120 Hz jump's first frame). The capsule is lifted by the skin
  width (`characterLift()`), so a character placed on the floor starts clear of it. Pairs
  and events treat a character like a non-trigger body (`Collision.rigidBody` is null). Before each step `applyWater()` turns the scene's
  `WaterVolume`s (`water.ts`) into impulses on awake dynamic bodies: buoyancy and drag at the centers of the eight
  parts of each collider's box (`floatShape()`), so floating bodies also turn level. `ccd` is Rapier's CCD; Rapier's
  speculative contacts already stop most straight-line tunneling without it. Rapier loads asynchronously: `Engine.create()` awaits `initPhysics()`, and code that steps a
  scene with rigid bodies without an Engine (tests) must await it first, or `step()` throws. A `PhysicsWorld` keeps a
  Rapier world (created on the first step, freed by `dispose()`, which `Scene.setRunning(false)` and `reset()` call)
  with a body and a collider per live `RigidBody`. It's stepped once per fixed step by `Scene.fixedUpdate` (after
  `fixedUpdate` hooks) with `Time.fixedDeltaTime`, only while playing, and `Engine.setPlaying(true)` calls
  `physics.reset()`. Each step syncs the component into Rapier, then steps and writes poses, velocities and `sleeping`
  back: bodies no longer live are removed; a type change rebuilds the body, and a change of the collider's settings or
  of the object's world scale (rounded, since a parented object's scale comes out of float32 matrices) rebuilds the
  collider, which drops its contacts, so don't rebuild one every step. A dynamic body whose pose changed outside the
  simulation counts as teleported: it wakes and its velocity is zeroed (after `resetState()` it keeps the velocity
  set with the move). A velocity that differs from the one last written back is a script's and is passed on;
  `force`/`torque` become one step's impulse. Kinematic bodies are position-based: their transform is their next
  pose. Moving a static body wakes every dynamic body. No Rapier type appears in the public API (the script types
  bundle it), and the release builds keep `__` properties unmangled for its WebAssembly glue (`mangle-props.mjs`).
- **Scripting** (`scripting.ts`, `typescript.ts`): a `ScriptAsset` (in
  `scene.scripts`, which scene clones share) holds TypeScript source. A user
  script *is* the component: `asset.create(overrides)` makes a `Script`
  instance, and every successful compile hot-swaps live instances in place
  (`Script._hotSwap`). The prototype changes, so registry and dispatch-list
  membership is redone. Before an asset first compiles, its instances are
  plain `Script` placeholders. Scripts import each other as `'./Name'`
  (`scriptImportName()`): compiling one compiles its stale imports first
  (`ScriptLibrary._compiling` is the stack that catches cycles), binds their
  frozen `exports` (a snapshot, not live bindings), records `dependencies`, and a
  successful compile recompiles the library's scripts that depend on it. A script
  without a default export has `ctor` null (a module, not attachable). Load a
  project's scripts by adding them all, then `compileAll()`, or an import of a
  script not yet added fails. `compile()` runs `stripTypes()`,
  which blanks types with spaces so every token keeps its line and column.
  It then rewrites `import … from 'messier'` into destructuring of the engine
  barrel, evaluates the result with `new Function` (with a `sourceURL`), and
  probes the class's public number fields for `defaults`. A `Script`'s
  `params` is a Proxy (override ?? default). Errors become `ScriptDiagnostic`s. Stack lines are mapped back
  with a calibrated `Function` header offset, and JS syntax errors (which
  `Function` reports without a position) are located through the
  `ScriptLibrary.locateSyntaxError` hook, which the editor implements.
  `scripting.ts` imports `./index` for the script API. That import is
  circular and only read lazily, so keep it that way.
- **Sky** (`sky.ts`, `shaders/sky.wgsl`, `skyRadiance()` in `common.wgsl`): `scene.sky` is a `Sky` (mode `color`,
  `gradient` or `image`). `color` is the old flat clear color, and the mesh shader's old hemispheric ambient and fake
  reflection gradient. Otherwise the sky pass draws a fullscreen triangle at depth 0 after the opaque meshes
  (`greater-equal`, so it only fills cleared pixels) and before the grid, reconstructing view rays from
  `frame.invViewProj`; and the mesh shader lights with it by image-based lighting (split sum, `environment.ts`):
  when the frame's sky values (`common.wgsl` offsets 44–67, minus `sky.lighting`, which applies when read) or the
  sky image change, two compute passes (`environment capture`, `environment filter`) bake the sky into a 128² cube
  with averaged mips, then a 6-mip specular cube (roughness `mip / 5`, GGX importance sampling that reads the mip
  matching each sample's solid angle) and a 32² irradiance cube (cosine-weighted average radiance); the 64² BRDF
  table (scale and bias to F0) is made once. `cube.wgsl` maps cube texels to directions in WebGPU's face order, and
  `tests/render` checks it against what's sampled. `SPECULAR_LEVELS` is mirrored by hand in `mesh.wgsl`. Image skies
  are equirectangular `rgba8unorm-srgb` textures, or for `.hdr` (Radiance RGBE) panoramas `rgba16float` ones:
  `loaders/hdr.ts` decodes them (flat and run-length scanlines; `encodeHDR()` writes them) into `Texture.hdr`, linear
  floats the renderer uploads as half floats with averaged mips (`ensureHdrTexture()`, one GPU texture for both `gpu`
  and `gpuLinear`), and `Texture.source` is then only a tone-mapped preview for thumbnails (a bare size under Node).
  The capture reads the mip with about one texel per cube texel. The
  gradient's sun follows the shadow-casting (or first) directional light; the capture leaves its disc out
  (`skyRadiance(d, level, 0)`), since lit surfaces already get the light's specular highlight. Saved in `settings.sky`, with `texture` as an image
  asset ref; `sceneAssetIds()` (not `collectAssetIds()`) counts it.
- **Fog** (`fog.ts`, `fogFactor()` / `applyFog()` in `common.wgsl`): `scene.fog` is exponential height fog (density,
  linear color, start distance, height falloff above a base height, how much covers the sky; density 0 is off), in the
  frame uniform's last two vec4s. Each shader fogs what it draws instead of a pass over the depth buffer, so blended
  meshes, particles and foliage (which don't write depth) fade by their own distance: the mesh and terrain fragment
  entries, `particles.wgsl` (additive ones fade toward black: `Material.maps.w`, the particle draw's `params.z`) and
  the sky pass (a ray that never ends, times `sky`; the environment capture stays unfogged). A flat-color background
  isn't drawn by the sky pass, so it isn't fogged. `Fog.amount()` is the CPU twin, which `tests/render` compares
  pixel for pixel. Saved as `settings.fog` only when it isn't the default.
- **2D** (`shapes2d.ts`, `draw2d.ts`, `font.ts`, `layers2D.ts`): `Shape2D`, `Image2D` and `Text2D` extend the abstract
  `Renderer2D` component. Each frame the renderer queries them, tessellates them on the CPU into a `Batch2D` through
  `targetMatrix()` (world matrix, or for `space: 'screen'` a map to CSS pixels from the anchor with Y flipped),
  and draws world-space ones after the grid (depth-tested, no depth write) and screen-space ones plus the `draw2d`
  immediate layer between the depth-tested and on-top overlay. Each space is sorted by 2D layer (the project's named
  list, `layers2D()`, set by the hosts on load from project.json's `"layers2D"`, written only when not the default; an
  unknown name counts as `Default`), then `order`, then (world space) back to front, then `hierarchyRank()` (a
  depth-first numbering, redone when `Transform._hierarchyVersion` changes): `compare2D()` is that order without the
  distance, which HUD picking and `ui.widgetAt()` use too. `draw2d.layer(name, order)` drawers are appended into the
  screen batch (`Batch2D.append()`) after their layer's components of that order and lower; plain `draw2d` goes last.
  `layer` is saved only when it isn't `Default` (likewise the later 2D fields at their defaults: `QUIET_2D` in
  `serialize.ts`, so older files don't change). Masks (`mask2d.ts`): a `Mask2D` draws nothing; `Clip2D` works out the
  clip planes over each renderer (the masks on its object and its ancestors, in its space; per frame and per transform)
  and the renderer cuts what the renderer built with `Batch2D.clipFrom()` (Sutherland–Hodgman per triangle, runs moved
  along), so masks can rotate and work in world space; `ui.widgetAt()`, `pickScreen2D` and `raycast2D` skip what they
  hide. Renderers cut their own parts the same way (`clipLocal()`: a fill, a text field's text). `slicedImage()` draws
  nine-sliced, flipped images. A renderer with an open popup (`_popupOpen()`, a dropdown's list) builds it after
  everything else in its space (`_buildPopup()`), and `ui.widgetAt()` checks open popups first. Shapes are
  plain triangles (MSAA smooths them); text is glyph quads sampling the shared `fontAtlas`, a single-channel
  signed distance field built from glyphs that an `OffscreenCanvas` rasterizes (none under Node:
  `fontAtlas.setRasterizer()` lets tests supply glyphs). Outlines are the same quads drawn first with a lower
  distance threshold. Images are quads whose vertices have threshold −2 and sample the image's linear (`rgba8unorm`)
  copy, so texels stay display colors; the batch records `runs` where the bound texture changes (glyphs bind the
  atlas, images their texture, solid triangles neither), and the renderer draws each stream as one draw per run with
  a bind group per texture and space. `raycastScene`/`worldBounds` include world-space 2D bounds; `pickScreen2D` picks the HUD.
- **Skinning and animation** (`skin.ts`, `animation.ts`, `shaders/mesh.wgsl`'s `vs_skinned`): a skinned mesh carries
  a `Skin` (`Mesh.skin`: 4 joint indices and weights per vertex, inverse bind matrices, and each joint's *path* from the
  object drawing it, `..` for the parent), so a mesh ref brings it back and a cloned hierarchy drives its own bones.
  `MeshRenderer.joints` resolves the paths (cached until any reparenting, `Transform._hierarchyVersion`). Each frame
  `SkinPalettes.prepare()` writes every skinned renderer's palette (joint world × inverse bind, in the renderer's
  local space, so the model and normal matrices still apply after skinning) into the object group's joint buffer, then
  last frame's palettes for TAA's motion vectors; `Object.skin` holds both offsets. It also gives the posed bounds
  (each joint's bind-pose box under its palette matrix), which `DrawList` culls by instead of the mesh's. The vertex
  stage blends four joint matrices; joints and weights come from a second vertex buffer (`SKIN_STRIDE_BYTES`), so
  skinning is the `skinned` variant (`vs_skinned`, and in `shadow.wgsl` `vs_skinned` / `vs_alpha_skinned`). As in
  glTF, the skinned object's own transform doesn't move the mesh. *Morph targets* (`morph.ts`): `Mesh.morph`
  (`MorphTargets`: per vertex, per target, a position and a normal offset) and a weight per target on the renderer
  (`MeshRenderer.morphWeights`, sized to the mesh by `syncMorphWeights()`; saved as the object's `morphWeights`, and a
  clip property of that name). `MorphBuffers.prepare()` gives every drawn mesh with targets a place in the object
  group's delta buffer (uploaded once; repacked when full) and every instance with a nonzero weight a record in the
  weight buffer (count, weights, last frame's weights); `Object.skin.zw` points at both (`w` = 0: none), and its
  bounds grow by the weighted targets for culling. Morphing isn't a variant: every mesh and shadow vertex stage calls
  `morph()` (`meshData.wgsl`) by `vertex_index`, before skinning. An `AnimationClip` is channels of keyframes
  (linear with slerp, step, cubic Hermite) on the position, rotation or scale of the object at a path from the
  `Animator`'s object (`animator.ts`); `updateAnimators()` runs while the scene runs, between `update` and `lateUpdate`
  (`Engine.step` and `Scene.update`). Each layer holds *playbacks* (a state and its normalized clock; a crossfade
  adds one and shifts weight onto it), and the pose is built per property in flat buffers: the base layer over the
  rest pose (each object's transform when first bound), each higher layer over what's below by weight and mask
  (override) or as each clip's change from its first frame (additive). Properties no playback animates aren't
  written, so scripts can move them. Root motion (`rootMotion`, `rootBone`): `_moveRoot()` adds up the root bone's
  position displacement over each base-layer step (per playback and clip, loops included, weighted like the pose) and
  moves the animator's object by its part across the object's local x/z; `_pinRoot()` puts the bone back at its rest
  x/z in the pose (not in previews). The state machine (`parameters`, `layers`) is plain JSON-shaped data, saved
  as is and read back through `readAnimatorParameters()` / `readAnimatorLayers()`, which the inspector's JSON field
  uses too; `clone()` deep-copies it. The glTF loader puts an `Animator` with every clip on the model's root
  (wrapping a root node an animation moves, so placing the model doesn't fight it) and makes sibling names unique
  in models with skins or animations. Clips are saved as `{ asset, index }` refs (`tagAssetResources()`,
  `SceneResources.animation`, `ProjectResources.animation()`); `animator` is a prefab component key. Channels can
  also target fields (`animatedFields.ts`: `active`, `<component>.<field>` from the `*_FIELDS` lists, behaviour
  parameters), which get slots of their own in the pose buffers over their value when first bound; arrays are
  written in place. Clips carry labels and events (`docs/design/timeline.md`); `Animator._advance()` collects the
  events each playback passed and dispatches them after the pose is written. `.anim` assets (`animFile.ts`, kind
  `'animation'`) are one clip each, saved as `{ asset, index: 0 }`. `Animator.preview()` / `endPreview()` pose a clip
  in edit mode and put the rest pose back: end a preview before anything serializes the scene. The editor's
  timeline panel (`src/editor/timeline.ts`, edits in `src/agent/clipEditing.ts`, ghosts in `onionSkin.ts`) is the only previewer; code that keeps or
  copies scene objects goes through `Editor.withRestPose(fn)`. The inspector marks animated rows by matching section
  titles and row labels against `ANIMATED_ROWS` in `inspector.ts`, so a new animatable inspector row goes there too.
- **Game UI** (`gameUI.ts`): the widgets (`Button`, `Toggle`, `Slider`, `TextField`, `Dropdown`, `VirtualStick`) are
  `Widget2D`s (`ProgressBar` is a plain 2D renderer: it takes no input), 2D renderers
  that build their own geometry into the 2D batch like `Shape2D` (screen space by default) and take events from the
  `ui` singleton (`UISystem`): `_pointerDown/Move/Up` in local units, `_submit`, `_adjust` (arrows). `Engine.step` runs
  `layoutUI()` every frame (so `Layout2D` places children in the editor too) and, while playing, `updateUI()` right after
  `input.beginFrame()`, before any script: every touch is a pointer of its own (the mouse only while no finger is
  down, since the first finger also acts as it), a pointer holds the widget it went down on until it's let go, and the
  press is taken from the game (`input.consume('MouseLeft')`, which hides a press and its release from scripts;
  `input.claimTouch()`, `TouchPoint.ui`). Keyboard and gamepad focus (`ui.focus()`, arrows, D-pad and left stick,
  Tab, Enter/Space/A to submit, Esc/B for `ui.cancelled`) only acts while a widget has it, and consumes the keys it
  uses. A widget whose `_takesText` is true (a `TextField`) takes the focus on a press and, while focused, sets
  `input.wantsTextInput` (only text widgets change it, in `syncFocus()`), gets `input.textInput` (`_type()`) and
  consumes every keyboard key but the modifiers. The hosts type through a hidden textarea (`bindTextInput()` in
  `src/inputBinding.ts`, focused while text is wanted and again on a tap, for phones' keyboards) holding one space, so
  a deletion without a key code still reads as Backspace; the editor lets its keys through to the game
  (`isGameTextInput()`), Esc included. On-screen controls press input actions through `input.pressAction()` / `releaseAction()` (added to the
  action's value; a release takes effect after the update, so a tap is always seen). Screen-space 2D scales by the
  scene's `uiHeight` in `Renderer2D.targetMatrix()`, which drawing, HUD picking, UI hit tests and the editor's drag
  (`uiScale()`) all go through. `ui.reset()` on Play, Stop and scene changes. `messier run` measures input positions
  in a 1280 × 720 view (`RUN_VIEW`) and runs the same two calls.
- **Particles** (`particles.ts`, `particleRenderer.ts`, `shaders/particleSim.wgsl`, `shaders/particles.wgsl`): a
  `ParticleSystem` component holds the emitter's settings and its emission only: `updateParticles()` (`Engine.step`
  and `messier run`, after the late update) advances every live system by game time in Play and real time in the editor
  (which previews every system, replaying one-shots), and each frame queues a `ParticleStep`: its seconds, the
  particles the rate spawned over it and the bursts (`play()`, cycles, `emit()`) at its end. A running scene starts
  `playOnStart` systems as they become live, like audio sources. Steps wait (the last two seconds of them) until the
  renderer next draws the scene: `ParticleRenderer.prepare()` takes them (`_takeSteps()`), merges them down to 32, and
  writes each into its own 256-byte uniform slot; the `particles` compute pass dispatches one slot after another over
  the system's ring buffer (64-byte particles, `maxParticles` of them, rebuilt when that changes): bursts take the next
  slots where the emitter is now, the rate's spawns are spread over the step's time and the emitter's path, the rest
  age and move (gravity, drag, turbulence) and die. The main pass draws each system after the transparent meshes, back
  to front, as six vertices per slot (an empty slot collapses), unlit, with the transparent meshes' blend states
  (`BLEND_STATES`); with TAA they leave the velocity target alone. GPU buffers of systems that weren't drawn for a few
  frames are freed. Simulation is visual only and isn't deterministic across GPUs; nothing reads it back. The editor
  draws an icon per system (picking like a light's) and the selected one's emission shape.
- **Foliage** (`foliage.ts`, `foliageRenderer.ts`, `shaders/foliageCull.wgsl`): a `Foliage` component scatters copies of
  its `source` object's mesh and material (a path from its object, usually an inactive child; not a skinned mesh) over
  the meshes of its object and its active descendants (`surface()`, the source's and `lodSource`'s subtrees aside):
  `density` per m² per triangle, seeded by the Foliage's seed and the renderer's and triangle's places, so the same
  settings and surface give the same instances and only the settings are saved (`FOLIAGE_FIELDS`, `foliage` in scenes).
  `instances()` scatters again when its key changes (`SCATTER_FIELDS`, the source's mesh, the mask's version, each
  surface renderer's mesh and `_worldVersion`); the fade, shadows and wind apply when drawn and don't rescatter. A
  painted density mask (`mask`: a grid of 0…255 run-length encoded by `encodeMask()`, over `maskArea`) keeps each copy
  with its factor, by a hash of the copy's own, so copies where it's full stay where they were; `paint()` makes and edits
  it (the editor's Paint mode: `Editor.foliagePaint`, pointer mode `paint`, a stroke per undo step). The copies never
  become objects: `FoliageRenderer` uploads them (position and scale, rotation; 32 B each) when the scatter changes, and
  each frame the `foliage` compute pass (a `sideEffect` declared before the shadow and main passes) culls each Foliage for
  the camera and, with `castShadows`, the cascades and the point/spot layers (up to 17 views; bounding sphere against
  the planes; thinned between `fadeStart` and `fadeEnd` by the camera's distance and a per-instance hash). Survivors are
  written as `Object`s into the view's region (the camera's and cascades' 65,536 slots, a point/spot layer's 8,192), the
  near ones from its start and, past `lodDistance`, the LOD level's from its end, each counted in its own
  `drawIndexedIndirect` arguments (a per-view count of slots taken keeps them apart). The main and shadow passes draw
  them with the ordinary pipelines through object bind groups per view: the region at a 256-byte-aligned offset with
  an identity instance list (near) or a backward one (far), so no `indirect-first-instance` is needed. Wind
  (`windStrength`, `windSpeed`, `windDirection`) rides in the instance `Object`'s `skin.x`/`skin.y`, which only the skinned
  stages read: `windOffset()` (`meshData.wgsl`) sways the plain mesh and shadow vertex stages (the shadow views' uniform
  carries the time). `cullFoliage()` is the pass's CPU reference (`tests/render` compares near and far sets);
  `RenderStats.foliage` counts scattered instances and `foliageDrawn`/`foliageShadows` the drawn ones, read back a few
  frames late.
- **Terrain** (`terrain.ts`): a `Terrain` component spreads a `TerrainData` (heights in meters on a (resolution + 1)²
  grid, row by row along x; a `.terrain` asset, kind `'terrain'`: a 16-byte header, "MTER", version, resolution, then
  float32 heights) over `size` × `size` meters centered on its object, colored by the object's own material (a
  MeshRenderer without a mesh, so it saves and edits like any). It draws as `TERRAIN_CHUNK`-cell chunks at one of
  `TERRAIN_LOD_LEVELS` levels each (by distance from the camera in chunk widths, with a tenth of slack against flicker),
  with skirts that face out so level boundaries don't crack. The chunks are `MeshRenderer`s of objects the Terrain owns
  and that aren't in the scene: `Renderer.render()` adds `terrain.renderers(eye)` to the draws, so they're culled,
  batched, shadowed and lit like meshes, with no variant of their own; they follow the terrain's world transform. Cells
  split from (−x, −z) to (+x, +z), as `heightAt()` assumes. `raycastLocal()` walks the grid (`raycastScene` uses it);
  a RigidBody with shape `'terrain'` gets a Rapier heightfield (rows along z, columns along x, transposed from the
  data; its collider key has the data's version); navmesh bakes and Foliage take `surfaceRenderers()`, full-detail
  chunks that aren't drawn. Edit `data.heights` then call `data.changed(region)`: meshes, colliders and scatters
  follow, and a terrain rebuilds only the chunks the regions since its last look touch (`editsSince()`, a short log;
  no region or a missed one rebuilds everything). `sculpt()` raises, lowers, smooths or flattens with a soft brush; the
  editor's Sculpt tools (`Editor.terrainSculpt`, sharing the `paint` pointer mode and `BrushTool` with Foliage painting)
  keep the changed rectangle's heights before and after as one undo step per stroke and save the asset. Splat layers
  (`layers`, up to `TERRAIN_LAYERS` `TerrainLayer`s: a linear color times an optional sRGB texture repeating every
  `tile` meters, a roughness) blend by `data.splat` (a byte per layer per grid point, summing to 255; null: all the
  first; `.terrain` version 2 keeps them after the heights, flag 1), edited by `paintSplat()` with its own version and
  region log (`splatChanged()`, `splatEditsSince()`). Without layers the object's material is the one layer
  (`drawLayers()`). The chunks draw with `terrain.material()`, a `Material` whose `terrain` is the Terrain: that selects
  the `terrain` variant key (`fs_terrain` / `fs_terrain_velocity`, group 1 the terrain's own:
  `Renderer.prepareTerrainMaterial()`, the splat map an rgba8unorm texel per grid point updated by region), and makes
  `materialsEqual()` false against any other terrain's. Chunk uvs run 0…1 across the terrain. Saved
  as `terrain: { size, textureScale, data: ref }` (`SceneResources.terrain`, `ProjectResources.terrain()`); the editor's
  ＋ Add → Terrain makes a flat 128-cell asset (`ProjectManager.createTerrainAsset()`), and `writeTerrain()` saves edits.
- **Audio** (`audio.ts`, `audioSource.ts`, `audioClip.ts`, `sfx.ts`): the `audio` singleton wraps one Web Audio
  context (master gain → compressor). Browsers only start audio after a user gesture and the engine never listens
  to the page, so the editor and `src/player.ts` call `audio.resume()` from their pointer/key handlers; before that
  (and under Node, where there is no `AudioContext`) `audio.play()` returns null. An `AudioClip` holds sample
  channels, with a lazily created `AudioBuffer`, and a `ClipRef`: `{ sfx }` (packed synthesizer parameters, rebuilt
  deterministically by `renderSfx`, like primitive args) or `{ asset, index: 0 }` (an imported sound file, a project
  `Asset` whose first file has an audio extension; decoded with an `OfflineAudioContext`, unless `Asset.stream`,
  saved in the asset's `.meta` and the packed manifest: then `AudioClip.streamed()` keeps the encoded file, and
  `audio.play()` plays it through an `Audio` element (`mediaElementClass()`, none under Node) and
  `createMediaElementSource`, into the same panner, gain and bus). `AudioSource` is a plain
  component; `Engine.step` runs `updateAudioSources()` (`playOnStart` each time a source becomes live, live
  volume/pitch) and `audio.update()` (listener at the rendered camera, voices follow their owner, and voices whose
  owner isn't live in the running active scene stop). `setPlaying(false)` calls `audio.stopAll()`. Mixer buses
  (`audioBus.ts`): `audio.bus(name)` makes one on first use; once the context exists it's a low-pass `BiquadFilterNode`
  into a `GainNode` into the master, and a voice with a bus (`PlayOptions.bus`, `AudioSource.bus`, saved only when set)
  connects to its filter. A bus change applies to its own nodes only (`applyBus`), so a fade elsewhere (scheduled on
  the audio clock) carries on; solo and `setBuses()` (the project's `audio.buses` from project.json, applied on load
  like input actions) apply to all.
- **Graphics path** (`graphics.ts`, `startupScript()` in `src/gamePage.ts`): the renderer sets `renderer.backend` and the
  `graphics` singleton scripts read, and `Renderer.create()` throws a `GraphicsError` with a reason when it can't draw.
  A built page runs `startupScript()` before the runtime, in ES5 on purpose (browsers without WebGPU may not parse the
  runtime): it shows the missing-WebGPU message and defines `messierReport()`, which the player calls for the other
  outcomes. It posts only to the project's `build.reportUrl`; without one nothing is ever sent.
- **Input** (`input.ts`, `gamepad.ts`, `inputActions.ts`): the `input` singleton holds keyboard state by
  `KeyboardEvent.code`, and mouse buttons (`Mouse*`) and gamepad controls (`Gamepad*`) as codes in the same sets. The
  engine never listens to the DOM. The editor forwards keydown/keyup in `bindKeyboard()`; the mouse and touches go
  through `bindPointer()` and gamepads through `bindGamepads()` (`src/inputBinding.ts`, shared by the editor, which
  forwards only during Play, and the player). Buttons come from `PointerEvent.buttons`, so chords (which fire no
  pointerdown) count. Every finger goes to `input.touches` (`touchStart`/`touchMove`/`touchEnd`) and the primary one
  also acts as the mouse. Gamepads are polled: `bindGamepads()` sets `input.gamepadSource` (`navigator.getGamepads()`),
  and `Engine.step` calls `input.beginFrame()` before the update phases, which reads every pad (`GamepadState`, the
  standard layout, sticks through a round dead zone with y up), and feeds the "any pad" state (the strongest value per
  control) into the key sets on changes, so `pressed`/`released` work for pads; analog values come from `value()`.
  Input actions (`InputAction`: button, axis or vector, with control lists per slot) are looked up by name before codes
  in `isDown`/`pressed`/`released`/`value`/`axis`/`vector`; their edges come from `actionsHeld` (taken in `endFrame()`)
  plus the frame's key presses, so a tap between updates counts. `DEFAULT_ACTIONS` (`horizontal`, `vertical`, `move`)
  are built in; `project.input.actions` (project.json's `"input"`, written only when non-empty) adds or redefines
  them through `input.setActions()`, which the editor, the player and `messier run` call on load. `Engine.step` calls
  `input.endFrame()` after the update phases (so `pressed`/`released`, `mouseDelta`, `scroll` and ended touches last
  one frame, including its fixed steps), then `setView()` with the rendered camera for `mouseRay()`, and `setPlaying`
  resets it. Pointer lock is only a request (`wantsPointerLock`): browsers grant it inside a gesture, so
  `bindPointer()` locks on the next pointerdown; `reset()` lets go through the host's `releasePointerLock`. The
  editor's **☰ → Input…** dialog (`src/editor/inputDialog.ts`) edits the project's actions.
- **Frame graph** (`frameGraph.ts`): `Renderer.render()` prepares uniforms and buffers, then declares the frame on a
  `FrameGraph`: the shadow map (persistent, owned by the renderer, a layer per cascade) and the canvas texture are *imported*; the
  `hdr color` (`rgba16float`), `main depth` (both multisampled with MSAA, one sample with TAA) and the multisampled
  `display color` (canvas format) are *transient*
  (`createTexture`, sized from the output size that `resizeIfNeeded()` sets). The passes: `shadow 0`… (one per cascade, each attaching its `layer`), `light shadow 0`… (one per point/spot layer,
  into `local shadow map`), `environment capture` and `environment filter` (compute, only in frames whose sky
  changed); `particles` (compute, when a particle system has steps to run: it writes buffers, which the graph doesn't
  track, so it's a `sideEffect` declared before `main`); `mesh cull` (compute, when GPU culling has large groups, a
  `sideEffect` before the shadow and main passes, see **Culling and instancing**; with occlusion culling also `depth
  pyramid` and `mesh cull late` after `main`, then `main late`); `light clustering` (compute, every frame, a `sideEffect`
  declared before `main` for the same reason: fills the cluster light lists, see **Lights**); `foliage` (compute, when
  there's foliage, a `sideEffect` declared before the shadow passes: culls it into objects and indirect arguments, see
  **Foliage**); `main` (meshes
  and sky as linear radiance into `hdr color`, cleared to alpha 0 so the tonemap knows where nothing was drawn; with
  TAA also `velocity`, `rg16float`); `taa` (TAA only: resolves `hdr color` into one of two persistent, imported
  history textures, reading the other); `bloom prefilter`, `bloom down 1`…, `bloom up …0` (only while
  `scene.post.bloom > 0`: transients of half, quarter… resolution, see `bloom.wgsl`); `tonemap` (bloom + exposure +
  ACES + gamma 2.2 into `display color`, the display-space background where alpha is 0, see `tonemap.wgsl`; per
  sample with MSAA, per pixel with TAA, which also copies the scene's depth into the multisampled `display depth`);
  `overlay` (loads `display color` and `main depth` or `display depth`; grid, world 2D, overlay, HUD; resolves into
  the canvas). The overlay pass is multisampled in both modes, so 2D and editor helpers stay smooth. Tone mapping per
  sample, before the resolve, keeps MSAA edges as they were when the scene shaders tone mapped; resolving HDR first
  would alias bright edges.
  `addRenderPass(name, setup)` / `addComputePass` declare what a pass reads (`read`, `readStorage`) and writes
  (attachments, `writeStorage`) and return its execute function; the draw code lives in private methods
  (`drawShadowCasters`, `drawScene`, `drawTaa`, `addBloom`, `drawTonemap`, `drawDisplay`); their bind groups over
  transients go through `Renderer.bindGroup()`, which remakes one when the pool hands out other textures. `execute()` orders passes by those dependencies (declaration order otherwise),
  culls passes nothing reads (unless they write an imported texture or are `sideEffect`), allocates transients from a
  pool (aliasing non-overlapping lifetimes, reused across frames, freed after 3 idle frames or a resize), infers
  usage flags, stores attachments only when a later pass reads them (imported ones always), and records one
  encoder with a debug group per pass. It doesn't import the renderer or touch the DOM: `tests/unit/frameGraph.test.ts`
  runs it on a fake device. Mipmap generation happens at upload, outside the graph.
- **Shader variants** (`pipelines.ts`): mesh and shadow pipelines aren't built by hand. A `MeshVariantKey` holds
  everything that changes one (pass, cull, alpha test, blend, color format, velocity format for TAA, sample count, depth format and compare);
  `meshVariantKey(pass, material, mesh, target)` derives it, with the formats from the frame graph's attachments
  (`FrameResources.target`), and is the only place that decides mesh pipelines. `Renderer.meshPipelines`
  (`MeshPipelines`) caches pipelines by `variantKeyString(key)` (shader modules and pipeline layouts cached apart):
  `get()` builds a miss synchronously and counts it in `RenderStats.pipelineBuilds`, `prewarm()` builds ahead with
  `createRenderPipelineAsync` (`Renderer.prewarm(scene)`, which the editor calls after a scene loads or an asset is
  placed). `allMeshVariantKeys()` lists every valid key; `test:render` builds them all. Material features a uniform
  or a placeholder texture can express (unlit, the main pass's alpha cutoff, the material maps) stay runtime
  branches in `mesh.wgsl`, not variants. The grid, overlay, sky, tonemap, mipmap and 2D pipelines are hand-built.
- **Lights** (`selectLights()` in `culling.ts`, clustered lighting in `clusters.ts`, `lightClustering.ts`,
  `shaders/clusters.wgsl`): each frame draws at most `MAX_LIGHTS` (4096): every directional light first, in scene order
  (so the first shadow-casting one stays the sun and the cascades' light), then the point and spot lights whose range
  sphere reaches into the view, ranked by intensity × range² / (distance² + 1) once they don't fit. Lights out of view
  or at intensity 0 are skipped, since they light nothing visible; `RenderStats.lightsDropped` counts in-view ones over
  the cap. The view is cut into clusters (16 × 9 screen tiles × 24 depth slices, logarithmic from the camera's near to
  its far plane); the `light clustering` pass tests each point and spot light's range sphere against each cluster's
  view-space box (boxes rebuilt only when the projection or target size changes) and lists the ones that reach it. The
  lists' buffer is an offset and a count per cluster, then one shared list of light indices (`CLUSTER_ENTRIES`) that
  clusters take room in with an atomic counter, so a crowded cluster loses nothing until the whole list runs out; each
  cluster's indices stay in light order. The mesh shader loops over the directional lights (`frame.clusterInfo.x` of
  them), then only its pixel's cluster (`clusterOf()`: tile from the fragment's position, slice from its view depth).
  `assignLights()` is the pass's CPU reference: `tests/unit/clusters.test.ts` checks it never misses a light, and
  `tests/render` compares the GPU's lists with it. The `CLUSTER_*` constants reach WGSL through `CLUSTER_WGSL`, prepended
  to the mesh and clustering shaders, so they aren't mirrored by hand.
- **Culling and instancing** (`culling.ts`, `batching.ts`): each frame `Renderer.render()` hands the live
  `MeshRenderer`s to its `DrawList`. Every renderer keeps a *slot* in the `objects` storage buffer (its `Object`)
  for as long as it's drawn; a slot is rewritten only when its transform (`Transform._worldVersion`), its mesh's
  bounds, its skin or morph offsets or the motion-vector mode change (with TAA, once more after a move, so the previous
  matrix catches up), and `DrawList.uploads` lists the slot ranges the renderer sends. A slot also holds the
  renderer's world-space box (axis-aligned, so a little loose for turned objects but never too small), which every
  view tests against its frustum (`frustumPlanes()` works on any view-projection: the camera, the cascades, the
  point/spot layers). The *groups* (same mesh and a material that looks the same, `materialsEqual()` found through
  `materialHash()`; `MeshRenderer.clone()` copies the material, so duplicates rarely share one object; shadow groups
  ignore the material unless it's alpha tested) are kept between frames and made again only when the renderer list, a
  mesh, a material (compared with a copy taken when they were made) or `castShadows` changes (`regroups` counts it),
  except a new mesh on a renderer that was alone in its groups and with its old mesh, when no one else uses the new
  one (a terrain chunk changing level): `swapMesh()` puts it into the groups in place (`meshSwaps`).
  Each frame a view's batches are its groups' members in view, their slots side by side in `instances`, and a batch
  is one `drawIndexed` whose first instance is its offset there: the shaders read `objects[instances[instance_index]]`.
  GPU culling (`meshCulling.ts`, `shaders/meshCull.wgsl`; `renderer.gpuCulling`, on where the device has
  `indirect-first-instance`): groups of `GPU_GROUP_MIN` (16) or more renderers skip the per-view tests and emission;
  `DrawList.gpuCull` lists them as batches (per level of detail, a region of 64-slot multiples each) and entries (slot,
  batches, lod), rebuilt on regroup, and the `mesh cull` compute pass (a `sideEffect` before the shadow and main passes)
  tests each entry's slot box (`boundsData`, uploaded with the slots' dirty ranges) against the camera and every shadow
  view, picks its level with the CPU's hysteresis (per-slot state on the GPU, zeroed for `takeFreshSlots()`), and
  appends it to its batch's region with an atomic count in that draw's indirect arguments; the main and shadow passes
  draw them with `drawIndexedIndirect` through a second object bind group whose instance list is the output. Small
  groups (a group out of a view costs no draw on the CPU; an indirect draw costs encoding even when empty) and blended
  renderers stay on the CPU. Counts reach `RenderStats` a few frames late (readback); `tests/render` compares both paths
  slot for slot and pixel for pixel, and turns GPU culling off for its same-frame count checks.
  Occlusion culling (`renderer.occlusionCulling`, on with GPU culling) splits the main pass in two for those entries:
  `mesh cull` draws early only what was seen last frame (a `seen` word per slot, zeroed for fresh slots and when
  occlusion turns on), `main` draws that and the CPU batches (and foliage), `depth pyramid` (`hiz.wgsl`: mip 0 the
  farthest sample of `main depth`, then min reductions in a persistent `r32float` chain, imported) and `mesh cull late`
  test every entry in view against it (its box's nearest projected depth against the farthest over its screen rectangle,
  at the level where that spans two texels; boxes reaching behind the camera always pass), draw late what wasn't drawn
  early and isn't hidden, and set `seen`; `main late` (loads everything) draws those, then the sky, blended meshes and
  particles. What's drawn early stays drawn, so the picture never changes, only the cost; a camera cut just makes one
  frame's early set stale. The frame graph orders a plain read declared between two writers of a texture between them,
  which is what puts the pyramid between the two main passes. Shadow views get no occlusion. `RenderStats.occluded`
  counts the hidden ones (also in `culled`), read back late; `tests/render` checks a wall hiding a row of boxes.
    Batches keep the order of their groups' first renderer. Levels of detail (`lod.ts`, `simplify.ts`): a renderer with
  `lod` on draws its mesh's chain (`meshLods()`: up to `LOD_LEVELS` coarser meshes, built on first use by a quadric
  edge-collapse simplifier that locks borders and seams, shared by every renderer of the mesh, not saved; none for
  skinned or morphing meshes; `prepareLods()` builds them while a scene loads, in `ProjectResources.instantiate()` and the
  editor's prewarm, so the first frame that draws one doesn't stop): each frame `chooseLevels()` picks a level per renderer from its world box's size on
  screen (`lodScale`, the projection's cot(fov / 2); orthographic views stay at 0) with hysteresis per slot, a group
  becomes a batch per level in use, and shadow casters draw one level coarser. Hand-made levels are an `LODGroup`
  (`lodGroup.ts`, saved as `lodGroup`, glTF's `MSFT_lod` imports as one): its children are the levels, and
  `updateLODGroups()` (first thing in `Renderer.render()`) picks one per group by its `worldBounds()` on screen and stamps
  the other levels' mesh renderers with the frame (`_lodHiddenFrame`, `lodHidden()`), so the marks expire on their own
  and nothing saved changes; raycasts still see every level. `renderer.frustumCulling` turns the culling off;
  `RenderStats` counts `instances` and `culled`. Neither file touches the GPU (`tests/unit/batching.test.ts`). A new
  `Material` field that changes the look must go into both `materialHash()` and `materialsEqual()` (and `clone()`, which
  the groups' copies come from), or look-alikes that aren't get merged. Blended materials (`material.blend` not
  `opaque`) go into `DrawList.transparent` instead, sorted back to front by their bounds' center every frame, merged
  only with look-alike neighbours in that order, drawn after the sky without depth writes, and cast no shadows.
- **Shadows** (`shadows.ts`): the first shadow-casting directional light gets cascaded shadow maps.
  `computeCascades()` splits the camera's view from its near plane to `scene.shadowDistance` into
  `scene.shadowCascades` (1–4) slices (between uniform and logarithmic spacing) and fits each an ortho box around the
  slice's bounding sphere, so the box never changes size as the camera turns, snapped to whole texels so edges don't
  shimmer as it moves. Each cascade is a layer of the `2d-array` shadow map. `mesh.wgsl` picks one by view depth
  (`frame.cameraForward`), blends into the next over the last tenth of each and fades out at the last one's end;
  normal offset and depth bias scale with the cascade's texel size. Point and spot lights with `castShadows` share a
  second `2d-array` map (`MAX_LOCAL_SHADOW_LAYERS` layers of 1024²): `assignLocalShadows()` gives layers to the lights
  whose range reaches into the view, nearest first (a spot light one, a point light six, its cube faces in
  `+x −x +y −y +z −z` order, slightly wider than 90° for filtering), skipping lights that don't fit. Their matrices
  go to the main pass in a storage buffer; a light's `params.z` is its first layer (−1: none) and `params.w` its texel
  size per unit of distance, and `localShadow()` in `mesh.wgsl` picks the face by major axis and offsets the point
  toward the light instead of biasing the nonlinear depth. No GPU in `shadows.ts` (`tests/unit/shadows.test.ts`).
- **Profiling** (`profiler.ts`, `gpuTimer.ts`, `src/editor/profilerPanel.ts`): the `profiler` singleton collects
  nested CPU sections (`begin(name)` / `end()`; a single branch while `profiler.enabled` is off) that `Engine.step`,
  `Scene.fixedUpdate` and `Renderer.render()` open around their phases, and `endFrame()` publishes them (tree order,
  smoothed averages, a frame-time ring). GPU time comes from `GpuTimer`, a `PassTimer` the renderer hands to
  `FrameGraph.timer` while profiling: each executed pass gets `timestampWrites`, the query set is resolved at the end
  of the encoder and read back asynchronously through a small pool of buffers, so `profiler.gpu` is a few frames
  behind. The device only has `timestamp-query` when the adapter offers it (`profiler.gpuSupported`). The editor's
  panel (toolbar button or `F2`) turns the profiler on while it's shown. Wrap a new engine phase or an expensive
  step in a section so it shows up there.
- **Quality tiers** (`quality.ts`, `docs/design/phase-6-platform.md`): the `quality` singleton holds a level (`auto` or
  a tier) and the tier in use; `QUALITY_PRESETS[tier]` is what the renderer and particles read each frame
  (`quality.settings`): render scale (multiplies the device pixel ratio in `resizeIfNeeded()`, so the canvas itself is
  smaller and the browser scales it up), cascade and point/spot shadow map sizes (`ensureShadowMaps()` remakes them and
  the frame bind group on a change), cascade and shadow layer caps, a light cap under `MAX_LIGHTS`, an LOD bias (on
  `lodScale` and `updateLODGroups()`), the particle scale (on the rate and bursts in `particles.ts`, a burst never below
  one) and bloom on or off. `high` must stay the renderer as it was without tiers (`tests/unit/quality.test.ts`), and
  the singleton starts at `high`, so tests, thumbnails and `messier` screenshots don't change. `auto` starts from
  `startingTier()` (the renderer reports a software adapter, hosts report phones through `isMobileDevice()` in
  `src/inputBinding.ts`), and `quality.frame()` (from `Engine.render()`, real frame time) steps down after a 2 s window
  under 50 fps and up after 10 s at 57+ fps, doubled per time the tier above was left; hitches over 0.25 s and the
  second after a change aren't judged. The project's level is `Project.quality` (project.json's `quality`, written
  only when not `auto`); the player sets it, the editor sets it (or the viewport's preview, `Editor.playQuality`) only
  for Play and goes back to `high` at Stop.
- **Engine vs editor:** `src/engine/**` must not import from `src/editor/**`
  and must not touch the DOM beyond the canvas passed to `Renderer`. That
  boundary is what lets `tests/render` run the engine under Node. The editor
  imports only through the barrel `src/engine/index.ts`.
  `Engine.step` skips rendering while the canvas has zero size (Scripts tab),
  but keeps updating the scene.
- **Persistence** (`serialize.ts`, `project.ts`, `src/editor/project.ts`):
  `serializeScene()` turns a scene into JSON-safe `SceneData`, and
  `applySceneData()` loads one into an existing `Scene` (scripts are looked up
  by name, so load them first). Meshes and textures are saved as a `ref`
  (`ResourceRef`): `{ primitive, args }` stamped by the `create*` generators, or
  `{ asset, index }` for the n-th mesh/texture of an imported model, stamped by
  `tagAssetResources()` in hierarchy order. Images (sky panoramas, textures loaded into a material) and sounds are
  single-file assets (index 0); the first file's extension tells `ProjectResources` the kind. A `Project` keeps every imported
  model's original files as an `Asset` and reloads them through the normal
  loaders (`ProjectResources`, which also keeps each model's loaded hierarchy to clone), so loaders must stay 
  deterministic. The glTF loader decodes `EXT_meshopt_compression` buffer views (`loaders/meshopt.ts`, our own decoder
  of the extension's bitstreams and filters; `tests/unit/meshopt.test.ts` checks it byte for byte against
  meshoptimizer, a dependency of `tests/` only) into buffers of their own before anything reads them, and skips
  fallback buffers. KTX2 textures (`textureTranscoder.ts`; `.ktx2` image assets and glTF's `KHR_texture_basisu`) keep
  their file in `Texture.compressed`; the renderer transcodes it at upload into `Renderer.compressedFormat` (BC7, ASTC
  4×4 or ETC2 by the device features `Renderer.create` requests; RGBA without them or for sizes that aren't whole 4×4
  blocks) and writes every mip level from the file (only an RGBA copy without mips gets them generated). The transcoder
  is Basis Universal's WebAssembly build, vendored in `public/basis/` (Apache-2.0, see its README), which the engine
  never loads itself: hosts register a loader with `setTextureTranscoder()` (the editor fetches it, `messier` and the
  tests read it from disk through `basisFactory()`, a built game gets it inline from `gameHTML()` only when
  `assetsUseKTX2()` says its assets need it, with the license). Build Settings' **Compress textures**
  (`Project.build.compressTextures`, `messier build --compress-textures`) runs `src/textureCompression.ts` on the build's
  subset: `textureRoles()` reads how the built scenes and the prefabs use each image (base colors, terrain layers,
  particles: ETC1S, sRGB; emissive maps and the sky: UASTC, sRGB; data maps: UASTC, linear; normal maps also
  renormalize mips; UI images and images with clashing uses: left alone), `compressGlb()` does the same for the images
  inside `.glb` models by their own materials (each image keeps its index as `image/ktx2`, its textures point at it
  through a required `KHR_texture_basisu`, so refs into the model hold; models with several buffers or meshopt are left
  alone), and Basis Universal's encoder (`public/basis/basis_encoder.*`,
  loaded only by the editor's Build dialog and `messier`, never in games) replaces PNG and JPEG files with `.ktx2`
  ones under the same asset ids (the subset's list only: the editor's assets aren't touched). An image asset's
  `compress: false` (its `.meta`, the asset panel's **Compress in builds**; a model's too) opts it out. With
  `compressTextures: true` (*When smaller*) an image whose KTX2 would grow stays, and nothing is kept unless the savings
  pass `TRANSCODER_BYTES` (what the transcoder adds to the page; free when the project has KTX2 already), so the game
  never comes out bigger; `'always'` keeps every KTX2 for the GPU memory. On disk a project is a **folder** (`projectFolder.ts`): `project.json`, `scenes/<Name>.messier`
  (one `SceneData` each), `scripts/<Name>.ts` and `assets/**`, where every file has a `<file>.meta` holding its id.
  In memory it's the same `Project`: a scene's id is its path, an asset's id is its meta id (and `Asset.path` its
  place under `assets/`), so refs and builds don't know about folders. Engine code reaches the folder only through
  `FolderIO` (`MemoryFolder` for tests and zips, a Node one in scripts and `tests/unit/nodeFolder.ts`, a
  `FileSystemDirectoryHandle` one in `src/editor/folderIO.ts`). When two files share a meta id (a copy made with
  its `.meta`), the one with the older `.meta` keeps it. The packed form (a GLB-style container: JSON manifest chunk
  + BIN chunk of asset files) is what builds embed; it was also the single-file `.messier` project format before
  0.4, which still opens. The editor's `ProjectManager` has two modes. A folder project: once a second it serializes
  the current scene and scripts and writes the scene, script and `project.json` files whose text differs from what
  it last wrote or read (`written`); `FolderSync` polls the folder (and uses `FileSystemObserver` where it exists),
  and `applyChanges()` (re)loads assets, swaps new meshes/textures/clips into live objects, and takes scripts, scenes
  and `project.json` edited outside. Folder work is serialized through `enqueue()`, and the editor's own writes are
  reported with `noteWrite()` so they don't echo back. Every folder the editor writes or opens also gets the script
  types: `.messier/messier.d.ts` (rewritten when it differs), a `tsconfig.json` and a `.gitignore` that leaves `.messier/` out (both only if missing), via
  `writeTypeFiles()`. The declarations come from `scripts/messier-types.mjs`, which bundles the engine's types with
  the TypeScript API (System-module `outFile`, renamed to `messier/engine/*` plus a `declare module "messier"`);
  `scripts/types-plugin.mjs` serves them in dev and emits `messier.d.ts` in builds, and the editor fetches that. A browser project (first visit, other browsers, old files)
  autosaves its packed manifest to IndexedDB as before. Neither writes while playing. Loading ignores unknown keys and
  keeps defaults for missing or mistyped values. Problems become warnings, not exceptions.
- **Format versions** (`sceneFormat.ts`): scene and prefab files share `SCENE_VERSION`. Every reader goes through
  `upgradeSceneData()` / `readPrefab()` (both `upgradeDocument()`), which run `MIGRATIONS` on a copy of an older
  document, so the rest of the engine only sees the current version, and newer versions are refused. Version 2
  renamed `material.texture` to `baseColorTexture` and added prefabs.
- **Prefabs** (`prefab.ts`, plus the instance parts of `serialize.ts`): a prefab is an asset (`assets/**/*.prefab`,
  kind `'prefab'`, JSON) whose objects all have an `id`. Instances are saved as `{ prefab, name, position, rotation,
  scale, overrides?, removed?, added? }` keyed by those ids; loading *expands* one (a copy of the prefab, nested
  instances expanded with ids prefixed `<nested id>/`, changes applied) and tags the objects with
  `GameObject.prefab` (instance roots) and `prefabNode` (their id in the instance). Saving captures the live objects
  against a fresh expansion (children are matched by `prefabNode`, anything else is *added*) and keeps the diff, so
  the JSON level (expand/diff) and the object level must stay exact inverses: `tests/unit/prefab.test.ts` checks
  round trips. Component keys of `ObjectData` are compared field by field (`COMPONENT_KEYS` in `prefab.ts`), the rest
  whole. `scene.prefabs` (a `ProjectResources`) looks prefabs up for saving, and `Scene.instantiate(name)` for
  scripts; whoever loads a scene sets it. A missing prefab leaves a placeholder that saves the instance unchanged
  (`_prefabStash`). Projects ship every prefab and what it uses (`Project.usedAssetIds`). In the editor, Create /
  Apply / Revert replace instance objects (`swapObjects`, undoable); a prefab changed outside rebuilds the instances
  from their saved data and clears the undo history.
- **Builds** (`src/editor/build.ts`, `src/gamePage.ts`, `src/player.ts`, `scripts/player-plugin.mjs`, `sceneManager.ts`):
  `Project.build` holds the scene order/inclusion, title and `physics` (saved in the manifest). Build fetches
  `messier-player.js`, or `messier-player-lite.js` when `projectUsesPhysics()` (`buildInfo.ts`: physics components in
  the built scenes or any prefab, prefab overrides included, or a script mentioning physics; `build.physics: 'always'`
  forces it) says the game doesn't need Rapier (the plugin bundles `src/player.ts` with a nested Vite build, the lite
  one aliasing Rapier to `physicsStub.ts`, which throws on use and makes `physicsMissing()` true; served by the dev
  server, emitted by `vite build`, always minified and mangled; only the full one carries Rapier's license notice),
  and writes a .zip with one `index.html`: that script inline plus `project.subset(buildScenes()).encode()` deflated
  by `compressProject()` (`CompressionStream('deflate-raw')`, named by the element's `data-encoding`, which the
  player inflates with `DecompressionStream`) as base64. With `build.split` (Build Settings' *Assets: Separate files*, `messier build --split`)
  `Project.encodeSplit(streamsSeparately)` leaves the large assets (models, images, sounds, terrain of 16 KB or more;
  never prefabs or clips, which are read without waiting) out of the page as `data/<n>-<name>` files in the zip: their
  manifest entries carry a `url`, `Project.decode` marks them `Asset.pending`, and `ProjectResources.load()` fetches
  them through `Project.fetchFile` (the player's `fetch`) when a scene's `prepare()` first needs them. Such a game must
  be served over HTTP; opened from the disk, the player says so. The player compiles the scripts and plays the
  scenes through `sceneManager` (showing a progress bar while they load: `#loading` in the page, `sceneManager.loadProgress`).
  `SceneSource.load(index, progress)` builds a fresh, not yet running scene (`ProjectResources.instantiate`, whose
  `prepare()` reports the fraction of assets loaded); `sceneManager` switches to it (`loadScene`, last call wins),
  keeps one ready (`preload`, taken by the next load of it), or moves its top-level objects under a new root in the
  active scene (`loadAdditive`: reparenting across scenes re-registers components and starts behaviours, see
  `_refreshState()`). `SceneStreamer`s (`streaming.ts`, `updateStreaming()` after the late update while playing, and
  in `messier run`) load and unload their scenes additively by the target's distance, with a margin
  (`UNLOAD_MARGIN`) against flicker. The editor attaches `sceneManager` during Play with the same build order, and
  handles `engine.sceneChanged` while playing as a runtime scene load. `src/player.ts` may only import the
  engine barrel and `src/inputBinding.ts` (which imports only the barrel); it's the whole game runtime. The page
  (`gameHTML()`) is `src/gamePage.ts` and the zip writer `src/zip.ts`, with no DOM, so `messier build` makes the same
  game (it gets the runtime from `bundlePlayer()` in `scripts/player-plugin.mjs`).
- **Editor** (`src/editor/editor.ts`) owns the Scene/Scripts view tabs
  (`setView`; scene shortcuts are off in the Scripts tab), selection, pointer modes
  (`click` → `orbit` after a 4 px slop, `gizmo`, `pan`, `fly`), keyboard
  shortcuts, Play and the undo `History`. `editor.scene` is `engine.scene`, the
  active scene. Play runs `scene.clone()` with a fresh `History`, and Stop
  switches back, so nothing has to be snapshotted or restored. Each scene has its own `History`: opening a scene
  makes a new `Scene` (sharing the script library) and `ProjectManager` keeps the ones switched away from, live, with
  their histories (`kept`, up to 8), since undo steps hold the live objects. A kept scene whose project data was
  replaced since (its file changed outside) is loaded again, and a prefab change forgets them all. Panels
  (`hierarchy.ts`, `inspector.ts`) call back into `Editor`.

## Invariants (breaking these causes silent rendering bugs)

- **`_`-prefixed names are internal**, and release builds mangle them
  (`scripts/mangle-props.mjs`: `_foo` → `_$1a`, still `_`-prefixed). Never access
  them by string, and never give public API a `_` name. Runtime code tells
  internal fields from public ones by the prefix (`Component.clone`/`toJSON`,
  `Behaviour.paramNames`, script hot swap). That's why a behaviour's private
  state must be `_`-prefixed (`private _baseY`), or it would show up as an
  inspector parameter.

- **Matrices are column-major** `Float32Array<ArrayBuffer>` (`Mat4`).
  `mat4.multiply(a, b)` = a·b (b applied first). Quaternions are `[x, y, z, w]`.
  Euler angles in the API are **degrees, XYZ order** (`quat.fromEulerDeg` and
  `quat.toEulerDeg` are inverses).
- **Reversed-Z** for the main camera: `mat4.perspectiveReversedZ`, a
  `depth32float` buffer (the frame graph's `main depth` transient) cleared to **0**, and `depthCompare: 'greater'`
  (overlay uses `greater-equal`). `Camera.screenRay` unprojects NDC z = 1 as
  near and z = 0 as far. The **shadow map's cascades use normal Z** (`ortho`, clear 1,
  `less`). Don't mix them up.
- **Lights shine along local −Z.** Use `quat.lookRotation(dir)` to aim one.
- **Uniform layouts are mirrored by hand** between TS and WGSL. When you
  change one side, change the other:
  - `Frame` (736 B, with the inverse view-projection, the sky, the shadow cascades, the previous view-projection, the
    TAA jitter, the cluster grid and the fog): `shaders/common.wgsl` ↔
    `Renderer.render()` (the `fv`/`fu`/`fi` offsets). Sky mode codes come from `SKY_MODE_INDEX`.
  - `Light` (64 B, 16 floats): `common.wgsl` ↔ the light packing loop in
    `Renderer.render()` (and the local shadow assignment after it, which fills `params.zw`). Type codes come from
    `LIGHT_TYPE_INDEX`.
  - `Material` (64 B): `meshData.wgsl` ↔ `Renderer.prepareMaterial()`. Its textures are bound in `TEXTURE_SLOTS` order
    (binding 1 base color, 2 the sampler, 3… the rest); `LINEAR_TEXTURE_SLOTS` are uploaded as `rgba8unorm`
    (`Texture.gpuLinear`), the others as sRGB (`Texture.gpu`).
  - 2D vertex (40 B: position 3, uv 2, color 4, threshold 1; threshold −1 = solid, −2 = image): `shape2d.wgsl` ↔
    `VERTEX2D_FLOATS` / `Batch2D.vertex()` and the 2D pipeline's attributes.
  - `Object` (model, normal matrix, previous model, then `vec4u` of the skin's joint offsets now and before and the morph
    delta and weight offsets, 208 B, `OBJECT_FLOATS`):
    one per renderer (its slot) in a storage buffer (`array<Object>`, looked up through `instances[instance_index]`), shared by the mesh and
    shadow pipelines (declared in `meshData.wgsl`) ↔ `DrawList.writeSlots()` (the offsets through a `Uint32Array` view), and
    `foliageCull.wgsl`'s copy of the struct, which foliage instances are written as.
  - `TerrainLayers` (96 B: four layers' color and roughness, their repeats, the resolution): `mesh.wgsl` ↔
    `Renderer.prepareTerrainMaterial()`.
  - Skin vertex (24 B: joint indices `uint16x4`, weights `float32x4`): `SkinIn` in `meshData.wgsl` and the skinned
    variants' second vertex buffer in `pipelines.ts` ↔ `Skin.vertexData()`.
- **Post-processing** (`postProcessing.ts`, `shaders/taa.wgsl`, `shaders/bloom.wgsl`): `scene.post` holds the
  antialiasing mode and the bloom settings (saved in `settings.post`). TAA jitters the main pass by a Halton (2, 3)
  subpixel offset per frame, added to mesh clip positions from `frame.jitter` (`frame.viewProj` itself stays unjittered,
  so the overlay pass's helpers don't shake), and the mesh shader's `fs_velocity` writes each opaque surface's motion
  from `frame.prevViewProj` and the instance's `prevModel` (the renderer keeps each `MeshRenderer`'s last drawn world
  matrix, `DrawList.previousWorld`). The resolve reprojects the history by the velocity of the nearest surface around
  each pixel (the camera's motion where only sky was drawn), clips it to the neighbourhood's color spread and blends
  in a tenth of the new frame. The history starts over on a resize, a new scene or a different `Camera` object
  (`Renderer.resetHistory()` for cuts). Bloom thresholds after exposure, with a soft knee and a Karis average against
  fireflies, and the tonemap pass adds it before the curve (over the background, in display space).
- **Shaders:** `common.wgsl` is *prepended* to `mesh`, `grid`, `overlay`, `sky`, `particles` and `envCapture` (after it, `cube`).
  It declares `@group(0) @binding(0) frame`, the sky texture and sampler, `PI` and `skyRadiance()`,
  so don't redeclare them. `meshData.wgsl` (the `Material`, `Object` and `SkinIn` structs) is prepended to `mesh` (after
  `common`) and `shadow`. `mesh` and `sky` output linear radiance with alpha 1; only `tonemap.wgsl` tone maps. In
  `mesh`, `shade()` samples the material and `lit()` lights any surface; `shadeTerrain()` samples a terrain's layers and
  calls the same `lit()`. The terrain's group 1 bindings reuse the material's numbers (WGSL allows it as long as no
  entry point uses both).
  `mipmap.wgsl`, `shape2d.wgsl`, `tonemap.wgsl`, `taa.wgsl` and `bloom.wgsl` are standalone (fullscreen passes with
  `layout: 'auto'`, a binding number per entry point's own inputs); `environment.wgsl` gets only `cube.wgsl`. The
  environment compute pipelines use `layout: 'auto'`, one entry point per group-0 binding set. Shaders load with Vite
  `?raw` imports, and `tests/render/run.mjs` emulates that with an esbuild plugin. `particleSim.wgsl` is standalone, with
  an explicit layout (its uniform takes a dynamic offset per step). `clusters.wgsl` is standalone with an explicit
  layout and mirrors the `Light` struct; it and `mesh` get `CLUSTER_WGSL` (the grid's constants) prepended, `mesh`
  before `common`. `foliageCull.wgsl` is standalone with an explicit layout and mirrors `meshData.wgsl`'s `Object`
  (it writes them), and its fade hash matches `foliage.ts`'s `hash2()` bit for bit.
- **Bind groups:** group 0 = frame (uniform, lights storage, shadow map,
  comparison sampler, sky texture, sky sampler, point/spot shadow map, its matrices storage, irradiance cube,
  specular cube, BRDF table, their sampler, the cluster light lists), group 1 = material, group 2 = objects (the slots, the joint matrices, the morph deltas, the morph weights and the frame's instance list, read-only storage). The frame
  group is rebuilt when the sky image changes (a 1×1 white placeholder otherwise).
  The shadow passes never bind the frame group (the shadow map would be in a usage conflict): their group 0 is their
  own (the view's matrix: one bind group per shadow view, cascades then point/spot layers, over 256-byte slots of
  one buffer), group 1 the objects (the same bind group), and the alpha-tested shadow variant binds the material (the
  same bind group as the main pass's group 1) as group 2. The 2D pipelines have their own group 0 too (view matrix,
  font atlas, sampler), so rebind the frame group before drawing anything that uses it after them.
- **Color spaces:** material and light colors are **linear**. Textures are
  `rgba8unorm-srgb`. Meshes and the sky render linear radiance into an `rgba16float` target, and the tonemap pass
  applies exposure, ACES and gamma 2.2 (the canvas is non-sRGB). Sky gradient colors are linear too (tone-mapped like
  lights). Anything display-space draws in the overlay pass, after the tonemap. `scene.background` and 2D colors (`Shape2D`, `Text2D`, `draw2d`) are display-space
  (written as is, no tone mapping). UI pickers convert with `hexToLinear`/`linearToHex` or,
  for display-space values, `hexToRgb`/`rgbToHex`.
- **Mesh vertex format:** interleaved `position(3) normal(3) uv(2)` floats,
  32 B stride, `uint32` indices, CCW front faces. Procedural meshes call
  `fixWinding()`. CPU copies are kept for raycasting. GPU buffers are created
  lazily, so after mutating `vertices`/`indices`, call `mesh.destroy()` to
  force a re-upload, and `computeBounds()`. Skinned meshes add a second buffer of joints and weights (above); their
  bounds and raycasts use the bind pose, culling uses the pose (`SkinPalettes`).
- **TypeScript typed arrays:** WebGPU's `writeBuffer` needs
  `ArrayBuffer`-backed views. Declare long-lived arrays as
  `Float32Array<ArrayBuffer>`, not bare `Float32Array`.

## Common tasks

**Add a behaviour (script component).** Subclass `Behaviour` in
`src/engine/behaviours.ts`, give it a unique `static readonly typeName`, public
number fields as parameters (with a constructor taking a partial init), `_`
names for private state, and add it to `BEHAVIOURS`. The inspector picks it
up automatically. Override only the hooks you need. User-written behaviours are
TypeScript `Script` classes edited in the Scripts tab (see `docs/scripting.md`).

**Add a component type.** Extend `Component` (data) or `Behaviour` (hooks). The
default `clone()` copies public fields (arrays one level deep, Signals fresh,
other objects shared); override it if that's wrong. To save it with scenes,
extend `objectFields`/`dataToObject` in `serialize.ts` (see below). Systems that
process every instance should iterate `scene.query(Type)`, not the hierarchy.

**Change the type stripper.** Add a snippet to `tests/render/ts-corpus.ts`.
`test:render` checks that the stripper's output, after minification, is
identical to esbuild's on that corpus and on every `src/**/*.ts` file without
parameter properties. Erase code with `blank()`/`replaceRange()`, which keep
widths. Never insert characters, because diagnostics rely on unchanged
positions.

**Add a component field (material, light, camera, rigid body).** Copy it in
`clone()`/`copyFrom()` and add it to the `*_FIELDS` list next to the class
(`MATERIAL_FIELDS`, `LIGHT_FIELDS`, `CAMERA_FIELDS`, `RIGID_BODY_FIELDS`) so
scenes save it. Old files without the key keep the default. For a new
component, extend `objectFields`/`dataToObject` in `serialize.ts` and the
round-trip test in `tests/render`, and add its key to `COMPONENT_KEYS` in `prefab.ts` so prefab instances
override it field by field. Agents set fields through `src/agent/fields.ts` (`COMPONENTS`, one `set_…` tool each):
give a new field an entry there with its type and a description (a new component, a `ComponentSpec`), or
`tests/unit/agent.test.ts` fails.

**Change the scene format.** New keys that old readers can ignore need nothing more. For anything old readers
would misread (a renamed or reinterpreted key), bump `SCENE_VERSION` in `sceneFormat.ts` and append a migration to
`MIGRATIONS` that upgrades the previous version's documents (scenes and prefabs; rename override keys
`<component>.<field>` too), add a case to the format test in `tests/unit/prefab.test.ts`, call the bump out in the
change log, and regenerate the example projects.

**Add a material or light property.** Add the field (and copy it in `clone()`
and the `*_FIELDS` list; a material field also in `materialHash()`/`materialsEqual()`),
extend the WGSL struct and the TS packing (keep 16-byte alignment, and grow
`*_UNIFORM_SIZE` if needed), add an inspector row in `inspector.ts`, and map it
in the glTF/OBJ loaders if a standard field exists.

**Add a 2D field.** Add it to `Shape2D`/`Text2D` and to `SHAPE2D_FIELDS`/`TEXT2D_FIELDS` (the default
`clone()` copies public fields), add an inspector row in `buildShape2D`/`buildText2D`, and include it in
`Text2D.layout()`'s cache key if it changes the layout. Validate enum values in `dataToObject`.

**Add or change a sound.** Synthesized sounds are `SfxParams` (`sfx.ts`); append new parameters to the end of
`SFX_KEYS`, since saved `{ sfx }` refs are positional lists. New presets go in `SFX_PRESETS` (they show up in the
inspector's clip picker). Rendering must stay deterministic (seeded noise only). Games trigger sounds from scripts
through `AudioSource`s their builders lay out (`soundObject()` in `src/demos/arcade/shared.ts`); a sound that must outlive
its object (a destroyed pickup, a scene change) goes through `audio.play()`, because a source's voices stop with it.
Unit tests get Web Audio from `tests/unit/fakeAudio.ts` (import it first, then `audio.resume()`); `played()` in
`demos.test.ts` counts a sound's plays.

**Add a shader feature or pipeline variant.** Only for what a uniform or a placeholder texture can't do (vertex
layout, blend or depth state, bindings, a stage). Add a field to `MeshVariantKey` and to `KEY_FIELDS` (the string
form's fixed order), derive it in `meshVariantKey()` from the material, the mesh or the target, and act on it in
`MeshPipelines.describe()`: pipeline state directly; a branch inside a stage every variant of the pass has as a WGSL
`override` constant set through the stage's `constants`; different inputs, bindings or stages as another entry point
(like the shadow pass's `vs_alpha` / `fs_alpha`) or another WGSL piece in `module()`, with a new pipeline layout in
`pipelineLayout()` if the groups change. Make `allMeshVariantKeys()` produce the new values, so `test:render` builds
them, and extend `tests/unit/pipelines.test.ts`. Bind what the variant needs in the draw loops when its key says so
(`drawShadowCasters` binds the material only for `alphaTest`). A variant's vertex stage must keep reading its `Object` as `objects[instances[instance_index]]`.

**Add a render pass.** Declare it in `Renderer.render()` on `this.graph`, with its draw code in a private method.
Declare every texture it samples or writes, since that's what orders and culls passes and sets usage flags; textures
it only needs for this frame are transients:

```ts
const bright = g.createTexture('bright', { format: 'rgba16float', scale: 0.5 }); // or `size: [w, h]`; default: output size
g.addRenderPass('bright pass', (pass) => {
  pass.read(hdr); // sampled through a bind group made in execute
  pass.colorAttachment(bright, { clearValue: { r: 0, g: 0, b: 0, a: 0 } });
  return (encoder, res) => this.drawBrightPass(encoder, res.texture(hdr));
});
```

Passes run after the passes whose textures they read, whatever order they're declared in. A pass whose results
nothing reads is culled: write an imported texture, or call `pass.sideEffect()` (readbacks, picking). Don't create
GPU textures for per-frame targets by hand, and don't bind the frame group in a pass that writes the shadow map (use
its own group 0, like `drawShadowCasters`). A bind group over a transient texture must be remade when the pool hands
out a different texture (see `drawTonemap`). Check `tests/.out/frame.png` afterwards; a pure refactor should leave it
pixel-identical with `Math.random` seeded (the demo's flickering light is random).

**Add a primitive.** Write the generator in `primitives.ts` (finish with
`.fixWinding()`, and `tag()` it with its arguments so scenes can rebuild it), add it to
`PrimitiveKind`, `GENERATORS` and `getPrimitive`, add a
`data-action="add-…"` button in `index.html` and the matching entry in
`Editor.bindToolbar()`.

**Add a toolbar action or shortcut.** Toolbar buttons use `data-action` and
are dispatched in `Editor.bindToolbar()`. Shortcuts live in
`Editor.bindKeyboard()` (ignored while an input or select is focused, and
while flying with right mouse). During Play, plain keys go to `input` instead
and only Esc (stop) and Ctrl shortcuts reach the editor, so new single-key
shortcuts are automatically unavailable while playing.
Update the help table in `index.html` and the controls table on the wiki's Editor-Guide page.

**Change what a built game does.** Edit `src/player.ts` (boot, input, error page) or `gameHTML()` in
`src/gamePage.ts` (the page). Check it for real: `test:ui` builds the demo, unzips it to
`tests/.out/game/index.html`, plays it from `file://` and screenshots `ui-game*.png`.

**Add or change a showcase game.** Each scene of the demo project beyond `Main` is built by a function: the games
in `src/demos/arcade/` (listed in `DEMO_GAMES`; `shared.ts` has the helpers) and Gem Rush in `src/demoGame.ts`. A game's
rules are script source strings, which `tsc` never checks, so play it in `tests/unit/demos.test.ts` (that's what
catches typos) and avoid backticks and `${}` inside them. Builders only lay out objects (pools are inactive
children the script hands out), so scenes round-trip through `serialize.ts`. Halos are stacked translucent `Shape2D`
discs (`glow()`): bloom (`scene.post`) only spreads light past its threshold, so it doesn't replace them. Keep `ambientIntensity` low (0.1 to 0.3) or metals wash out (with a gradient or image sky,
`sky.lighting` takes its place: a daylight sky is much dimmer than the sun, see the `Sky` defaults), and
unlit emissive strengths near 1. The menu scene must be named `ARCADE_SCENE`, and its stands are named after the
scenes they load. `test:ui` writes `ui-<game>.png` and `ui-game-<game>.png`: **look at them**.

**Change anything in the demo project.** `buildDemoProject()` (`src/demoProject.ts`, engine-only) assembles it:
`Main` from `src/demo.ts` plus the sample models, then the showcase scenes, with fixed scene and asset ids. The
editor opens it through the normal project load on a first visit (kept in the browser), and `examples/Demo/` is the
same project as a folder. `examples/` is ignored by the engine repository: `examples/Demo/` is a git repository of its
own (the generator keeps its `.git`), so commit demo changes there. After changing a builder, a demo script or a sample model, run `npm run generate:demo` (and commit in `examples/Demo/`):
`tests/unit/demo-project.test.ts` writes a fresh copy to `tests/.out/demo-folder` (opens it, type-checks its scripts)
and, when `examples/Demo/` exists, compares every project file and fails while it's stale. The example repositories
don't track `.messier/messier.d.ts` (their `.gitignore` leaves it out, like any project's), so the comparison skips it;
the test type-checks the demo scripts against freshly built types with `tsc`. Keep the builders deterministic (`seeded()`, no
`Math.random` or dates at build time).

**Change the Material Lab example.** `buildMaterialLabProject()` (`src/demos/materialLab/`, engine-only) builds
`examples/MaterialLab/`, a second example project (its own git repository, like `examples/Demo/`) that shows the
material maps. Its textured meshes and materials all come from `public/models/material-lab.glb`, whose textures are
procedural (`scripts/generate-material-glb.mjs`, `npm run generate:materials-glb`); the builders only lay them out. After
changing either, run `npm run generate:materials` and commit in `examples/MaterialLab/`.
`tests/unit/material-lab.test.ts` plays both scenes, checks every map resolves after a folder round trip and fails
while the folder is stale. The example generators share `scripts/example-project.mjs`.

**Change the Twilight Heist example.** `buildTwilightHeistProject()` (`src/demos/twilightHeist/`, engine-only, all
primitives) builds `examples/TwilightHeist/` (its own git repository), a stealth game that shows shadows and blended
materials. Its `Heist` script detects the thief by the same rule the renderer shadows by: a ray from each tower lamp
blocked by anything that casts a shadow (opaque and `castShadows`), so keep lamp housings `castShadows = false` and
keep the shadow-casting lights within the point/spot shadow budget (four spots and one point light now). Walls are
the boxes of leaf meshes under `Solid` that stand on the ground. After changing the builder or its scripts, run
`npm run generate:heist` and commit in `examples/TwilightHeist/`;
`tests/unit/twilight-heist.test.ts` plays it (walking, coins, being seen, hiding in a shadow, getting caught,
escaping) and fails while the folder is stale.

**Change the Aquarium example.** `buildAquariumProject()` (`src/demos/aquarium/`, engine-only) builds `examples/Aquarium/`
(its own git repository), a reef whose creatures show the animation system: squids and kelp from `tentacle.glb`, the
pufferfish and jellyfish from `blob.glb`, the rest from primitives. Its own clips are written as keyframes in
`clips.ts` and saved as `.anim` assets (`assets/animations/`, fixed ids); the animators' state machines, blend trees
and layers are set up in `scene.ts`. Scripts only steer and set parameters and triggers, and answer clip events
(`thrust`, `pulse`, `opened`). Groups aren't saved with scenes, so scripts join theirs in `start()` (the squids and
the manta join `big`); schools are found by their parent object. After changing the builder, its scripts or the two
sample models, run `npm run generate:aquarium` and commit in `examples/Aquarium/`;
`tests/unit/aquarium.test.ts` plays it for 32 seconds (it runs `updateAnimators` in its frame loop, unlike the other
example tests) and checks every feature really drives its creature, and fails while the folder is stale.

**Change the Outpost example.** `buildOutpostProject()` (`src/demos/outpost/`, engine-only) builds `examples/Outpost/` (its
own git repository), a first-person shooter that shows imported models and prefabs. Its models come from
`public/models/outpost.glb`, a kit of parts (`scripts/generate-outpost-glb.mjs`, `npm run generate:outpost-glb`).
`buildOutpostPrefabs()` turns kit parts into prefab assets (`assets/prefabs/`, fixed ids; `prefabFromObject()` makes
random object ids, so the builder renumbers them), Heavy Drone being a variant of Drone; `buildOutpost()` lays the
scene out as prefab instances through `scene.instantiate()` (the scene's `prefabs` is the project's
`ProjectResources`), and the scripts instantiate bolts, effects and later waves at runtime. It plays with the mouse
(`input.mouseDelta`, `lockPointer()`, `MouseLeft`). After changing the builder, its scripts or the kit, run
`npm run generate:outpost` and commit in `examples/Outpost/`; `tests/unit/outpost.test.ts` plays it (looking, walking,
shooting, barrels, pickups, every wave, winning and losing) and fails while the folder is stale.

**Change the Waterworks example.** `buildWaterworksProject()` (`src/demos/waterworks/`, engine-only, all primitives) builds
`examples/Waterworks/` (its own git repository), a physics platformer where each obstacle is a physics feature: the
player is a `CharacterController`, the pressure plate a trigger driving the gate's hinge motors, the laser fence a
collision layer, the canal a `WaterVolume` with a raft moored by a spring joint, the bridge a chain of hinged planks
under hammers on motor-driven hinges, the cannonballs CCD bodies, and the exit a slider joint. Layer numbers are the
constants at the top of `scene.ts`. The player presses only lightly on moving bodies it rides (the raft), or it pushes
them under. After changing the builder or its scripts, run `npm run generate:waterworks` and commit in
`examples/Waterworks/`; `tests/unit/waterworks.test.ts` plays every obstacle and fails while the folder is stale.

**Change the Lanternfall example.** `buildLanternfallProject()` (`src/demos/lanternfall/`, engine-only) builds
`examples/Lanternfall/` (its own git repository), a night valley sized past the renderer's limits on purpose: Phase 5
is measured with it (`docs/design/lanternfall.md`, `docs/design/phase-5-scale.md`). The ground is a terrain
(`assets/terrain/Valley.terrain`, fixed id): `valley.ts` turns its heightfield into `TerrainData` with four splat
layers painted by rule (`valleyTerrain()`), and the builder stands lanterns on it (`groundHeight()` reads it as it
draws); the grass is a Foliage over it. `public/models/lanternfall.glb` (`scripts/generate-lanternfall-glb.mjs`,
`npm run generate:lanternfall-glb`) is only the grass tuft now. Lanterns are prefab instances. The `Benchmark` scene loads `Valley` additively and
flies a fixed path, recording the profiler; `tests/benchmark/run.mjs` (`npm run bench` in `tests/`) builds the game,
plays it in headless Chromium on the machine's GPU and prints a row for the example's `BENCHMARK.md` (kept by the
generator, like `FRICTION.md`): add one before and after each Phase 5 step. After changing the builder, its scripts or
the kit, run `npm run generate:lanternfall` and commit in `examples/Lanternfall/`; `tests/unit/lanternfall.test.ts`
checks the content, flies the benchmark and fails while the folder is stale.

**Change the command line.** `scripts/messier.mjs` is the `messier` CLI's Node side (arguments, the folder on disk,
the TypeScript checker, Dawn's WebGPU for screenshots, stdio, output); what it does to a project lives in `src/cli/`
(engine imports only, no Node APIs; `src/cli/index.ts` is everything the script imports, bundled once so the engine's
singletons exist once), so `tests/unit/check.test.ts` and `tests/unit/agent.test.ts` run it on a `MemoryFolder` and
spawn the script for the rest. The script ends with `process.exit()`: Dawn keeps Node's event loop alive. `messier
check` must never write to the project: it loads through an overlay that keeps writes (new `.meta` ids) in memory. A
new problem it finds is a `Diagnostic` with a file when there is one; errors and warnings fail a check, infos don't.
`messier run` (`src/cli/run.ts`) mirrors `Engine.step`'s phases and seeds `Math.random`; keep it in step when the
frame changes.

**Change the agent tools, the MCP server or the assistant.** `src/agent/` (engine-only) is the command layer both use:
`tools.ts` (every tool validates its input against its schema and records its changes in a `ChangeSet`, so a failed call
changes nothing), `fields.ts` (what each component's `set_…` tool takes: keep it in step with the engine's `*_FIELDS`
lists; `tests/unit/agent.test.ts` fails otherwise), `describe.ts` (paths like `Player/Body`, `Cube[1]`, `#id`),
`inputTools.ts` (the project's input actions, through `AgentHost.inputActions`/`setInputActions`), `audioTools.ts` (its
mixer buses, `audioBuses`/`setAudioBuses`), `navigationTools.ts` (`bake_nav_mesh`, `find_path`: read-only, on the
host's scene) and `animationTools.ts` (`.anim` clips and animators: an edit builds a new clip with `clipEditing.ts`, which
the timeline shares, and hands it to `AgentHost.writeAnimation`, which writes the file and swaps it into the animators;
`createAnimation` adds the asset; the editor doesn't undo an asset's creation, as with the timeline's ＋ Clip). Tool
modules import only types from `tools.ts`, which lists them all; `ToolError` and `findAsset` live in `lookup.ts`, so a
module that needs them at run time doesn't make an import cycle. `src/cli/session.ts` runs them on a project folder (saving a changed scene, refusing to save one whose
references didn't load unless `force`), `mcp.ts` speaks the protocol (stdout carries only JSON-RPC; scripts/messier.mjs
sends the console to stderr). The editor bridge (`docs/design/editor-bridge.md`) lets `messier mcp` run scene tools in
an open editor: `scripts/bridge-server.mjs` serves HTTP on 127.0.0.1 and announces itself in the folder's
`.messier/bridge.json` (`BRIDGE_FILE`); `src/cli/bridge.ts`'s `ToolRouter` sends scene tools on the editor's open
scene there and the rest to the session, after a `flush`; `src/editor/bridge.ts` finds the file, connects
(`EventSource` for calls, `fetch` for replies and state) and runs calls through an `EditorAgent` of its own, so they
are undo steps. Messages are in `src/agent/bridgeProtocol.ts` (bump `BRIDGE_PROTOCOL` when either side would misread
the other); `tests/unit/bridge.test.ts` covers routing and the server, `test:ui` connects the real editor. The
bridge's editor-only tools are defined in `src/agent/editorTools.ts` and run in `src/editor/bridgeTools.ts`; scripted
input for them and for `messier run` is `src/cli/scriptedInput.ts`. An editor is also paired by hand with a code
(`pair_editor`, `src/editor/bridgeDialog.ts`); the server then runs file tools on a copy of the editor's project.

The assistant's model side is `src/agent/llm/` (no DOM, shared with the evals): provider adapters (raw `fetch` + SSE;
keep the conversation append-only and send each provider's replies back unchanged, thinking signatures and all;
OpenAI itself goes through `responses.ts`, the services that copied its older API through `openai.ts`),
`conversation.ts` (the loop), `compact.ts` (summarizes when the context fills up), `prices.ts` (list prices: update them
with the providers'), `images.ts` (image models). Its editor side is `src/editor/assistant/`: `editorHost.ts` (one undo
step per tool call, no changes during Play), `panel.ts`, `chats.ts` (kept in IndexedDB, `src/editor/historyDB.ts`, with
the snapshots of `src/editor/snapshots.ts`), `budget.ts`, `imageTool.ts`, `voice.ts`. `src/editor/playtest/` runs
`run_scene` and `check_project` in a Web Worker with an engine of its own, so a run can't touch the editor's scene or
hang it. `tests/unit/assistant.test.ts` covers the wire formats; `tests/ui/assistant.test.mjs` drives the panel against
`tests/ui/mockLLM.mjs`, and `tests/ui/bridge.test.mjs` the bridge.

**Project trust.** Scripts run in the editor's page and can read its storage (API keys, other projects), so
`ProjectManager.load()` takes whether the project is trusted: made here, or a folder the user said yes to (kept by
handle). Otherwise `ScriptLibrary.held` stops every compile until the user agrees. Any new way to open a project or to
run its scripts must respect it. It's a question, not a sandbox: a trusted project's scripts can still read everything.

**Change or add an eval.** `evals/tasks.ts` has the tasks, each with a fixture and a reference solution as tool calls;
`tests/unit/evals.test.ts` checks that the reference passes and the untouched fixture doesn't. Graders judge outcomes,
mostly by playing the scene, not how the model got there. `npm run eval -- --model <id>` runs them against a real model
(it costs money; keys come from the environment), `--model reference` without one. Don't tune tools or prompts against
the tasks tagged `holdout`.

**Make an edit undoable.** Push a `Command` with `undo`/`redo` closures to
`editor.history` *after* applying the change. For transform edits, use
`beginTransformEdit(obj)` / `commitTransformEdit(obj)`, which skip no-op
commands. Call `hierarchy.markDirty()` after structural changes.

**Change the sample glTF.** Edit `scripts/generate-sample-glb.mjs` and run
`npm run generate:sample`. `tests/render` asserts the lantern's mesh and light
counts, so update it too. Then run `npm run generate:demo`, because the demo project embeds the file. The skinned
sample, `public/models/tentacle.glb` (a jointed tube with three clips), comes from `scripts/generate-skinned-glb.mjs`
(`npm run generate:skinned`); `tests/unit/animation.test.ts` and `tests/render` load it. The morph sample,
`public/models/blob.glb` (a sphere and a belt sharing two targets, with two weight clips), comes from
`scripts/generate-morph-glb.mjs` (`npm run generate:morph`); `tests/unit/morph.test.ts` and `tests/render` load it.
The Aquarium example builds on both, so run `npm run generate:aquarium` after changing either.

**Record a change, cut a release.** Every user-visible change adds a line under `## [Unreleased]` in
`CHANGELOG.md` (Added / Changed / Fixed / Removed), in the same commit. Never edit the version by hand: it lives in
`package.json` (the editor shows it through `__APP_VERSION__`, and `flake.nix` reads it), and
`npm run release -- <patch|minor|major|x.y.z>` bumps it in `package.json` and `package-lock.json`, dates the
Unreleased section, and refreshes `npmDepsHash` in `flake.nix` (the lockfile's version field is part of that hash). It refuses with uncommitted changes or an empty Unreleased section, and prints the commit and
tag commands without running them. While 0.x, bump minor for features and breaking changes to saved files or the
script API, patch for fixes. `SCENE_VERSION`/`PROJECT_VERSION` are separate file-format numbers; call out a bump in
the change log. `tests/unit/version.test.ts` checks that it all agrees. Pushing the tag runs
`.github/workflows/release.yml`, which checks the tag against `package.json`, builds, runs the unit tests and publishes
a GitHub release: that version's `CHANGELOG.md` section as the notes and the built editor as
`messier-editor-v<version>.zip`. CI has no GPU, so run the render and UI tests before tagging. Run it by hand (Actions
tab, a list of tags) to make or refresh releases for tags that already exist.

## Gotchas learned the hard way

- Coplanar editor geometry (the grid at y = 0.002 over a floor at y = 0)
  z-fights with standard depth. That's why the main pass uses reversed-Z.
  Don't "simplify" it back to `depth24plus`/`less`.
- Picking priority in the viewport is: **gizmo handles → light icons →
  meshes**. When the UI test or a user clicks a point that projects onto the
  selected object's gizmo axis or center, a drag starts instead of a
  selection. That's intended, so pick click targets in tests away from
  gizmo axes and light icons.
- Clicking empty viewport space **deselects**. In UI tests, focus the canvas
  with `canvas.focus()` instead of clicking it before sending shortcuts.
- Screen-space UI isn't drawn or picked in the editor's 3D view. A UI test that clicks or drags a HUD element must be
  in the 2D view (adding a screen-space element from the Add menu switches to it).
- `createImageBitmap` doesn't exist under Node. The render test stubs it, so
  glTF textures fail to load there by design (a warning is logged). Textures
  are covered by the browser test.
- WGSL: `textureSample` must stay in uniform control flow (it sits at the top
  of `fs_main`, before `discard`). Inside loops and branches use
  `textureSampleCompareLevel`/`textureSampleLevel`.
- The code editor inserts text with `document.execCommand('insertText')`.
  It's deprecated, but it's the only way to keep the textarea's native undo
  stack. Don't replace it with `value =` or `setRangeText` (those are
  fallbacks only).
- `locateSyntaxError` cancels the window `error` event so a script's syntax
  error never reaches the console, which would fail `test:ui`. Script
  runtime errors aren't logged to the console either. The editor shows them
  instead.
- During Play, `engine.scene` is the play copy, and the objects in it are
  different instances from the ones you edited. UI tests that read state during
  Play must look it up again through `window.engine.scene`.
- The editor boots from the IndexedDB autosave when there is one (or reopens the last project folder). `test:ui`
  relies on puppeteer's fresh temporary profile to start from the demo, and its
  project checks (reload, scenes, Save/Open) run last because they replace the
  scene. Headless Chromium has no folder picker: `test:ui` replaces `showDirectoryPicker` with one that returns a
  folder in the origin-private file system (`navigator.storage.getDirectory()`), a real
  `FileSystemDirectoryHandle`, and writes files into it with `window.__fs` to act like a file manager. When
  debugging in a normal browser, clear site data to get back to the demo.
- Chrome warns in the console when an `AudioContext` is created before a user gesture, and `test:ui` fails on
  console warnings. That's why `audio.resume()` (not `play()` or `decode()`) creates the context, and decoding uses
  an `OfflineAudioContext`. `test:ui` also launches Chromium with `--autoplay-policy=no-user-gesture-required`.
- Dawn under Node prints `maxDynamic…BuffersPerPipelineLayout artificially
  reduced` warnings. They're harmless.

## Style

- Licensing: the engine is PolyForm Shield 1.0.0 with the additional permissions in `LICENSE-EXCEPTIONS.md`.
  Don't change `LICENSE`, `LICENSE-EXCEPTIONS.md` or the `license` field without the owner, and don't copy in
  third-party code whose terms conflict with them.
- TypeScript strict, ES modules. The only runtime dependency is Rapier (physics); add another only for a strong
  reason, check that its license allows bundling it into games, and add its license to `thirdPartyLicenses()` in
  `scripts/player-plugin.mjs`, which puts it into every built game.
- Match the surrounding code: small focused modules, comments that explain
  *why* (or a non-obvious layout), not what.
- 2-space indent, single quotes, trailing commas, about 140-column lines.
