# Phase 5: Scale

**Status:** complete. Every step is done: the Lanternfall greybox and its baseline row, clustered forward lighting,
GPU-driven and occlusion culling, LOD and compressed assets (with streaming builds), terrain and foliage, and the two
proposed additions (fog, HDR skies). Each section below ends with what was built and how it measured; what's left is
listed under **Loose ends** at the end. The measuring stick is [Lanternfall](lanternfall.md).

Phase 5 makes big, busy scenes possible: many lights, many objects, big worlds, small downloads. Each item below has a
goal, a design against what exists today, the files it touches, steps that each end with something that runs, tests,
and risks.

## How it's measured

Every step is measured the same way, so the order can change if the numbers say so:

- **Lanternfall's benchmark:** a fixed 60-second flight through the valley at its busiest, with `Math.random` seeded.
  It records frame time (average, 1% low, worst), CPU sections and GPU pass times (`profiler`, `profiler.gpu`) and the
  renderer counters (`RenderStats`). Each step adds a row to the example's `BENCHMARK.md` before and after.
- **The render test still passes:** `test:render` passes and `tests/.out/frame.png` looks the same, or changes only
  where the step means it to.
- **A CPU reference for GPU work:** every new compute pass gets a CPU implementation in a GPU-free module, which a
  unit test runs under Node and the render test compares against a GPU readback. That's how `culling.ts`,
  `batching.ts` and `frameGraph.ts` are already tested.

## Order

| Step | Item | Why here |
| --- | --- | --- |
| 0 | Lanternfall greybox and the baseline row | Nothing to compare against otherwise |
| 1 | Clustered forward lighting | The largest gap the baseline will show (light cap, cost per pixel), and isolated to the renderer |
| 2 | GPU-driven and occlusion culling | Removes `DrawList.build`'s CPU cost; terrain and foliage need it |
| 3 | LOD and compressed assets | Triangles and download size; LOD selection fits into step 2's culling pass |
| 4 | Terrain and foliage | Builds on steps 2 and 3 |
| between | Fog, HDR skies (both done) | Small, independent; Lanternfall's open questions ask for both |

## 0. Baseline

Lanternfall's plan, step 1: the valley ground, about 600 placeholder lanterns as point lights, grass instances, the
moon, and the benchmark flight. No workarounds, so the row shows what the engine does today. Today that means 128
lights in view at most, chosen by relevance (`selectLights()` in `culling.ts`), and every lit pixel looping over all
of them.

**Done:** `src/demos/lanternfall/` and `examples/Lanternfall/` (640 lanterns, 4,000 tufts), the `Benchmark` scene, and
`tests/benchmark/run.mjs` (`npm run bench` in `tests/`). Baseline on an RX 6600 at 1920 × 1080 in headless Chrome:
about 140 fps on average but 33 fps in the slowest 1%, CPU 6.7 ms a frame (5.9 of them in `render > prepare`), GPU
6.4 ms (5.4 in `main`), about 100 lights drawn and 160 more in view dropped per frame. Two runs agree within 2%.

## 1. Clustered forward lighting

**Goal:** thousands of lights in view. Each pixel only pays for the lights that reach it.

**Today:** `Renderer.render()` packs up to `MAX_LIGHTS` (128) lights into a storage buffer, and `mesh.wgsl` loops over
all of them for every lit pixel. `selectLights()` already skips lights out of view and ranks the rest.

**Design:**
- **The grid:** a froxel grid over the view, 16 × 9 tiles across the screen and 24 slices in depth. Slices are
  logarithmic in view depth between the near plane and a far bound (the shadow distance or the camera's far plane,
  whichever is smaller; lights beyond it go in the last slice).
- **Cluster bounds:** each cluster's view-space box, kept in a storage buffer. They're computed again only when the
  projection or the output size changes.
- **A `light clustering` compute pass:** declared on the frame graph before `main` (`addComputePass`, like
  `particles`). One invocation per cluster tests each light's range sphere against the cluster's box (a cone for spot
  lights, later) and appends the matching light indices to a global index list through an atomic counter. It records
  an offset and a count per cluster, with a fixed cap per cluster (128 to start, a quality setting later).
- **Directional lights:** they stay outside the grid and are looped first, as now. They're few and light every pixel.
- **Shader:** `mesh.wgsl` finds its cluster from the fragment's position (`@builtin(position)` xy) and view depth,
  then loops only over that cluster's indices. The `Light` struct is unchanged. The `Frame` uniform gains the grid
  size and the depth-slice constants, mirrored by hand in `common.wgsl` and the `fv`/`fu` offsets in
  `Renderer.render()` (an invariant in AGENTS.md). Every main-pass variant takes the new path; no new shader variant.
- **The cap:** `MAX_LIGHTS` goes from 128 to 4096 (64 bytes each, a 256 KB buffer). `selectLights()` keeps culling
  and ranking, which then only matters past 4096.
- **Unchanged:** local shadows (`assignLocalShadows()` in `shadows.ts`) still hand out their 12 layers nearest-first,
  and a light's `params.z` still points at its first layer. Particles are unlit; transparent meshes use the same
  shader and get clustering for free.

**Files:** `renderer.ts` (the pass, buffers, frame uniform), `shaders/mesh.wgsl`, `shaders/common.wgsl`, a new
`shaders/clusters.wgsl`, a new GPU-free `clusters.ts` (grid math and a CPU reference), `culling.ts` (cap),
`profiler` section names.

**Steps:**
1. `clusters.ts`: grid math, cluster boxes, and CPU assignment of lights to clusters. A unit test with known
   layouts (a light in one corner reaches only those clusters; a light behind the camera reaches none).
2. The compute pass and buffers. The render test reads the GPU lists back and compares them with the CPU reference.
3. The shader switch, with the demo frame matching the old loop's frame within a small tolerance.
4. Raise `MAX_LIGHTS`; a 1000-light render test scene with pixel checks at a few lit and unlit spots.
5. Lanternfall benchmark row.

**Risks:** storage buffer limits on phones (`maxStorageBufferBindingSize`, buffers per stage); answered by a smaller
grid and cap on low quality tiers (Phase 6). Very large lights land in every cluster; that's correct, and their cost
shows in the benchmark.

**Done:** `clusters.ts` (grid, boxes, `assignLights()` as the CPU reference), `lightClustering.ts` and
`shaders/clusters.wgsl` (the pass), the cluster loop in `mesh.wgsl`, `MAX_LIGHTS` = 4096. One change from the design
above: no fixed cap per cluster. A first version gave each cluster 128 fixed slots, and the render test's field of 1,000
small lights showed dark tiles wherever a far cluster was reached by more (up to 179); dense strings of small lights,
like Lanternfall's washing lines, would do the same. Each cluster now counts its lights, takes that much room in one
shared list (512K entries, 2 MB) with an atomic counter, then writes them, so only an exhausted list cuts a cluster
short. The lists compare equal with the CPU reference (0 of 3,456 clusters differ), and the demo frame is unchanged
within run-to-run noise.

Lanternfall's benchmark, same flight and counters as the baseline: 199 fps on average (was 141), 121 fps in the
slowest 1% (was 33), worst frame 11.8 ms (was 33.2), GPU 3.0 ms (was 6.4; `main` 1.4 ms, was 5.4; `light clustering`
0.08 ms), CPU 4.9 ms (was 6.7), 261 lights drawn and none dropped (was 100 and 162). Why the CPU's `render > prepare`
also got faster (5.9 → 4.3 ms) isn't traced; the likeliest cause is less waiting on a GPU that's no longer behind.

## 2. GPU-driven and occlusion culling

**Goal:** tens of thousands of instances without the CPU walking all of them every frame, and without drawing what
walls hide.

**Today:** every frame `DrawList.build()` (`batching.ts`) tests every `MeshRenderer`'s bounds against the camera
frustum and each shadow view, groups the visible ones into batches by mesh and look-alike material, and rewrites the
whole `Object` storage buffer (`emit()`). One `drawIndexed` per batch.

**Design:**
- **A persistent instance buffer:** each renderer keeps a slot in the `Object` buffer. Only renderers whose world
  matrix changed are written. That needs a list of changed transforms; `Transform` already counts `_worldVersion`, so
  the renderer compares versions instead of rewriting everything.
- **Cached batches:** batches are rebuilt only when the set of renderers or their meshes and materials changes. The
  scene's component registry (`Scene._registry`) gets a version counter, bumped by `Component._sync()`; materials get
  one too, with `materialHash()` / `materialsEqual()` unchanged.
- **A `cull` compute pass:** one invocation per instance:
  - tests the instance's bounds against the view's frustum (the same test as `boxOutsideFrustum()`);
  - then tests them against a **depth pyramid** (Hi-Z) built from the previous frame's depth, reprojected with
    `prevViewProj` (TAA already keeps it);
  - writes visible instances' indices into a compacted list per batch, and the batch's `drawIndexedIndirect`
    arguments (instance count, first instance).
- **Two phases:** instances that pass the frustum but fail against last frame's pyramid are tested again against
  this frame's after the first draw, and drawn if visible. Without this, objects coming into view pop in a frame late.
- **Shadow views:** the same pass with each cascade's and light's matrix (frustum only; no occlusion for shadows).
- **Device features:** `firstInstance` in indirect draws needs the `indirect-first-instance` feature. The renderer
  requests it when the adapter has it (next to `timestamp-query`, where the device is requested in `renderer.ts`) and
  keeps the CPU path otherwise. Core WebGPU has no multi-draw-indirect, so there's still one indirect draw per batch:
  the CPU cost goes away, the number of draw calls doesn't.
- **The CPU path stays:** for devices without the feature, for `renderer.frustumCulling = false`, and for
  `tests/unit/batching.test.ts`.

**Files:** `batching.ts`, `renderer.ts` (the passes, indirect buffers, `drawScene`, `drawShadowCasters`),
`culling.ts`, `scene.ts` (registry version), `material.ts` (version), `transform.ts`, new `shaders/cull.wgsl` and
`shaders/depthPyramid.wgsl`, `frameGraph.ts` (if indirect buffers need declaring as storage writes).

**Steps:**
1. Persistent instance slots and dirty uploads on the CPU path alone. `batching.test.ts` keeps passing; the
   benchmark shows the upload saving.
2. Cached batches with registry and material versions; tests for when they rebuild.
3. Frustum culling in compute with indirect draws; the render test compares the GPU's visible set with the CPU's.
4. The depth pyramid and occlusion, two-phase; a render test where a wall hides a row of boxes and the culled count
   rises while the frame stays the same.
5. Shadow views through the same pass. Lanternfall benchmark row.

**Done so far (sub-steps 1 and 2, the CPU path):** slots in the object buffer that are written only when they change
(`DrawList.uploads`), a per-frame instance list the vertex stages read their `Object` through
(`objects[instances[instance_index]]`, which is also what the cull pass will write), and groups kept until the
renderers, their meshes, their materials (checked against copies with `materialsEqual()`: `materialHash()` doesn't
tell textures apart) or `castShadows` change. Two changes from the design above: no registry or material version
counters (comparing the renderer list and the material copies each frame is exact and cheap enough, and in-place edits
like `baseColor[0] = …` would slip past a version), and each slot also keeps its world-space box, which made the
per-view frustum tests about three times cheaper. The demo frame is pixel-identical (the render test now seeds
`Math.random`).

Lanternfall's benchmark, two runs each, same flight: `cull + batch` 3.9 ms → 1.4 ms, CPU 5.1 → 2.5 ms, 190 → 370 fps
on average, 114 → 164 fps in the slowest 1%. The GPU's time also fell, 3.2 → 1.8 ms, with the same work: the GPU no
longer waits on the CPU and clocks up, so GPU times are only comparable between runs with the same CPU load. What's
left of `cull + batch` is the per-view tests (about 5,500 renderers against 17 views) and the per-frame checks of the
groups, which sub-step 3 moves to the GPU.

**Reordered:** after the CPU half, `build()` took 1.3 ms for Lanternfall's 5,481 renderers and the frustum tests were
only 0.3 ms of it (the rest is the per-frame change checks that keep the cached data exact), so culling MeshRenderers
on the GPU would have saved about 0.3 ms. GPU culling went to foliage instead (step 4), whose instances never become
renderers: there it removes the per-object CPU work entirely. Culling MeshRenderers on the GPU and occlusion stay on the
list for when the numbers ask for them.

**Sub-steps 3 and 5 (done): GPU culling of MeshRenderers, shadow views included.** `DrawList` keeps slots and groups
and, for groups of 16 or more renderers, tables of batches (a region per level of detail) and entries; the `mesh cull`
compute pass tests every entry against the camera and the shadow views, picks its level of detail (step 3's selection,
with the same hysteresis, state per slot on the GPU) and appends it to its batch with an atomic count in that draw's
indirect arguments, drawn with `drawIndexedIndirect` (each region its first instance: `indirect-first-instance`, else
the CPU path). The first version took every group and was slower: Lanternfall's 64 terrain chunks are groups of one,
and an indirect draw costs encoding in each of 17 views even when empty (passes 0.32 → 1.34 ms, 372 fps). Keeping
small groups on the CPU, where a group out of view costs no draw, fixed that: cull + batch 0.59 → 0.43 ms, passes 0.35,
CPU 1.60 → 1.55 ms, 548 fps either way. The render test compares both paths slot for slot (camera and four cascades,
LOD included) and pixel for pixel. Building it also fixed a CPU bug: a slot handed to a new renderer kept the previous
one's level-of-detail state.

**Sub-step 4 (done): occlusion culling, two-phase.** Built differently from the design above: no reprojection of last
frame's pyramid. Each slot keeps whether it was seen last frame; the early main pass draws those (and every CPU batch),
the `depth pyramid` pass reduces this frame's depth so far (mip 0 the farthest MSAA sample), and `mesh cull late`
tests every entry in view against it, draws late what wasn't drawn early and isn't hidden, and records what it saw.
The late pass then draws them and everything that needs all opaque surfaces (sky, blended, particles). Nothing is
ever drawn a frame late, and nothing reprojects, so a camera cut costs one frame of a stale early set instead of
needing `resetHistory()`; what's drawn early stays drawn, so occlusion only changes the cost, never the picture. The
frame graph learned to put a plain read declared between two writers between them (the pyramid reads the depth the
early pass wrote, before the late pass adds to it). Shadow views stay frustum-only. The render test hides 18 of a row
of 40 boxes behind a wall, pixel-identical to the frame without occlusion, with MSAA and with TAA. Lanternfall, two
runs each: instances 606 → 460, triangles 34k → 30k, GPU 1.52 → 1.28 ms (main 0.65 → 0.57 + late 0.07, pyramid 0.15);
CPU 1.63 → 1.69 ms and 528 → 500 fps, since the headless run is CPU-bound and the split adds a pass. The valley is
open ground, so it's the gentle case: indoor scenes and towns hide far more.

**Risks:** TAA and occlusion both reproject; a fast camera cut needs `resetHistory()` to also reset the pyramid.
Skinned and morphing instances cull by their posed bounds (`SkinPalettes`, `MorphBuffers`), which must reach the GPU
pass. Debugging GPU culling is hard, so the CPU reference comparison comes before the switch.

## 3. LOD and compressed assets

**Goal:** fewer triangles far away, and smaller downloads that load faster.

**Mesh LOD:**
- **LOD chains:** `Mesh.lods`, built at import by a quadric-error simplifier (own code in a new GPU-free
  `simplify.ts`, keeping the "no runtime dependencies" rule; meshoptimizer's simplifier, MIT, is the fallback, used
  only in the editor and the CLI). Simplification is deterministic, so LODs are rebuilt on load like primitives, with
  a cache in `.messier/cache/` so the editor doesn't redo the work every time.
- **Selection:** by the bounds' size on screen, with hysteresis so an object at the boundary doesn't flicker between
  levels. It runs in step 2's culling pass, and on the CPU path too.
- **Authored LODs:** `MSFT_lod` from glTF, and an LOD group on a parent object (children as levels) for hand-made ones.
- **Shadows:** casters use one level coarser than the camera's choice.

**LOD chains without hitches (done):** `prepareLods()` builds every `lod` renderer's chain (inactive pool objects too)
while a scene loads (`ProjectResources.instantiate()`, behind the loading bar; the editor's prewarm), a mesh per task.
The simplifier got about a quarter faster (welding by a numeric hash of the positions' bits instead of strings, normals
checked without allocating, neighbour lists as small arrays, dead triangles compacted out): 65,000 triangles to an
eighth in about 0.4 s. A cache on disk isn't needed then: the cost moved to loading, where it's paid once. Prefabs
instantiated at run time still build theirs on first draw, if their meshes weren't in a loaded scene.
**Authored LODs (done):** an `LODGroup` component whose children are its levels, each with a smallest screen size
(the same measure as the automatic chains), optionally culled below the last; `updateLODGroups()` picks a level per
group before the renderer gathers its draws and hides the others' mesh renderers for that frame only (a frame stamp, so
nothing saved changes and removed groups leave no marks). glTF's `MSFT_lod` imports as one (`MSFT_screencoverage` as the
sizes). Editor section with the level drawn now, `set_lod_group`.

**Compressed geometry, decoding (done):** `loaders/meshopt.ts` is our own decoder of `EXT_meshopt_compression`'s three
bitstreams (attributes 0xa0, triangles 0xe1, index sequences 0xd1) and three filters, so no dependency was added;
meshoptimizer is a dependency of `tests/` only, where its encoder makes the fixtures and its decoder is the reference
(byte for byte, filters within one unit). The glTF loader decodes compressed views into buffers of their own and skips
fallback buffers. It decodes 4.2 MB of vertices in 16 ms (meshoptimizer's WebAssembly: 6 ms). Encoding meshes at build
time is left out: the compressed project already roughly halves mesh data, and an encoder would be a new dependency in
the editor.
**Done first: smaller builds where the bytes actually are.** Measuring the demo build (6.1 MB) showed 72% is Rapier's
inlined WebAssembly, which every game carried, 16% the project (base64, uncompressed) and 12% the engine; the example
projects' assets are 9–525 KB. So builds now leave Rapier out of games that don't use physics
(`messier-player-lite.js`, `buildInfo.ts`'s `projectUsesPhysics()`, Build Settings → Physics: When used / Always), and
embed the project deflated (`CompressionStream`, inflated by the player). Twilight Heist went from about 5.3 MB to
552 kB, the Aquarium to 595 kB, the Material Lab to 682 kB; the demo, which uses physics, from 6.1 to 5.3 MB.
Lanternfall keeps physics for its terrain collider (5.8 MB).

**Compressed geometry (meshopt):**
- Support `EXT_meshopt_compression` in `src/engine/loaders/gltf.ts`, where `UNSUPPORTED_REQUIRED` refuses it today.
- The decoder (MIT, small) becomes the second runtime dependency after Rapier. AGENTS.md asks for a strong reason and
  its license in `thirdPartyLicenses()` (`scripts/player-plugin.mjs`). A much smaller download is that reason.

**Compressed textures, at run time (done):** Basis Universal v2.50's prebuilt transcoder is vendored in `public/basis/`
(1.06 MB of WebAssembly). The engine never loads it itself: `setTextureTranscoder()` takes each host's loader (editor:
fetch; `messier`, tests: disk; a built game: inline, only when `assetsUseKTX2()` finds `.ktx2` assets or glTF models with
`KHR_texture_basisu`). `Texture.compressed` keeps the file; the renderer transcodes it at upload into BC7, ASTC 4×4 or
ETC2 (the device features it requests) or RGBA, and writes the file's mips. BC7/ASTC/ETC2 take 1 byte per texel against
RGBA's 4. Tests: fixtures in `tests/fixtures/` (ETC1S and UASTC quadrants, and a small project using one), transcoding
in Node, every path uploading in Dawn, and a built game with a KTX2 texture playing in Chromium with BC7.

**Compressed textures, at build time (done):** Build Settings' **Compress textures** and `messier build
--compress-textures` run `src/textureCompression.ts`: roles from how scenes and prefabs use each image (ETC1S for
colors, UASTC for the sky and for data maps, which skip sRGB; normal maps renormalize their mips; UI images stay),
Basis Universal's encoder (`public/basis/basis_encoder.*`, 3.3 MB, loaded only by the editor's Build dialog and the
CLI), and `.ktx2` files under the same asset ids in the build's subset. An asset's `.meta` `compress: false` opts it
out. Then `compressGlb()` extended it to the images inside `.glb` models (by the model's own materials; images keep their
indices as `image/ktx2` behind a required `KHR_texture_basisu`). Emissive maps moved to UASTC after the Material Lab's
circuit traces came out pale in ETC1S. Measured: the examples' textures are small procedural PNGs, so their files move
a few kB either way (Outpost's crate 18 → 4 kB, Material Lab's metal map 19 → 36 kB) while the page gains the transcoder
(Material Lab 693 kB → 2.2 MB, Outpost 5.3 → 6.7 MB): the option pays for itself in download only with large textures,
and always in GPU memory (a quarter of RGBA). Lanternfall has no image textures to measure. So the setting became *Off / When smaller /
Always*: *When smaller* keeps an image's KTX2 only if it's smaller, and keeps none unless they save more than the
transcoder costs (`TRANSCODER_BYTES`, 1.15 MB; free when the project has KTX2 textures already), so a build is never
bigger than without it: the Material Lab and Outpost now build to exactly their uncompressed sizes (their textures would
save 22 and 16 kB). *Always* keeps everything compressed for the GPU memory.

**Compressed textures (KTX2 / Basis Universal):**
- Support `KHR_texture_basisu` in glTF and `.ktx2` image assets.
- A transcoder (WASM, Apache-2.0) turns them into what the GPU takes: BC7 on desktop, ASTC or ETC2 on phones. The
  device requests `texture-compression-bc`, `-astc` and `-etc2` when the adapter has them, and falls back to RGBA8.
- **Encoding happens only at build time:** a **Compress textures** option in Build Settings and in `messier build`,
  with a per-asset override in the asset's `.meta` (normal maps and UI images often stay uncompressed). The encoder
  runs in the editor and the CLI, never in games.

**Streaming builds (done):** `build.split` keeps the large assets (16 KB or more; not prefabs or clips) as
`data/<n>-<name>` files beside the page; `Project.decode` marks them `Asset.pending` and `ProjectResources.load()`
fetches each when a scene's `prepare()` first needs it (prefabs' dependencies load with the first scene, as before),
so a game starts on its first scene's files. The page then needs HTTP: opened from the disk, the player shows why.
Single-file builds stay the default, since they open anywhere.

**Streaming builds (optional in this phase):** today a built game is one `index.html` with the project inline. Split
it so the first scene's assets load first and the rest are fetched per scene. This touches `src/gamePage.ts`,
`src/player.ts`, `sceneManager.ts` and the zip writer.

**Steps:** simplifier and LOD chains with unit tests (triangle counts, no cracks along borders); LOD selection;
meshopt loading with a test fixture; KTX2 transcoding with fixtures for each format; build-time encoding and a build
size check; Lanternfall benchmark row and download size.

**Risks:** each WASM module adds download size to every game; load them only when a project uses compressed
assets. Simplifying skinned meshes must keep joint weights valid.

**Done so far: mesh LOD chains and selection.** `simplify.ts` is a quadric-error edge-collapse simplifier in plain
TypeScript (half-edge collapses only, so levels reuse the mesh's vertices; border and seam vertices locked so pieces
don't crack apart; collapses that flip a triangle or break the link condition refused; deterministic), and
`simplifyLevels()` takes a whole chain in one run (about 0.6 s for 65,000 triangles down to an eighth). A
MeshRenderer's `lod` (saved only when on) draws `meshLods()`: up to three levels of about half the triangles each,
built on first use and shared, none for skinned or morphing meshes (their weights would have to follow). `DrawList`
picks a level per renderer from its box's size on screen, with hysteresis, splits each group into a batch per level,
and gives shadow casters one level coarser. A render test's field of 180 spheres goes from 706,000 to 134,000
triangles with 354 pixels visibly different. Everything listed as left here then got done (above), except the `.messier/cache/` (see **Loose ends**).

## 4. Terrain and foliage

**Goal:** big outdoor worlds that can be edited in the editor, without generating ground meshes in code.

**Terrain:**
- **A `Terrain` component:** a heightmap (a 16-bit PNG asset) and up to 8 splat layers, each a material (base color,
  normal, roughness), blended by splat maps.
- **Rendering:** chunks in a quadtree, coarser with distance, with skirts so seams between levels don't crack.
  Heights are read in the vertex stage of a terrain shader variant (a new `MeshVariantKey` field, built in
  `MeshPipelines.describe()` per AGENTS.md's "Add a shader feature or pipeline variant").
- **Physics:** a Rapier heightfield collider, added to `colliderDesc()` in `physics.ts`.
- **Navigation:** terrain as an input to the navmesh bake (`forEachInput()` in `navigation.ts`), sampled as a
  heightfield instead of triangles.
- **Raycasts:** heightfield ray marching in `raycast.ts`, so picking and `raycastScene()` hit it.

**Editor tools:** sculpt (raise, lower, smooth, flatten) and paint (splat layers, foliage density). Each brush stroke is
an undo step holding the region it changed.

**Foliage:**
- Density maps painted on the terrain; instances scattered deterministically per chunk (seeded by the chunk's
  position), so nothing but the maps needs saving.
- Drawn through step 2's GPU culling, with distance fade and wind in the vertex shader (no morph targets).
- Grass as cards; bigger plants as meshes with LODs from step 3.

**Saving:** terrain data as assets (a `.terrain` folder with the height and splat PNGs and a small JSON file),
referenced by id. The component gets a key in `serialize.ts`, in `COMPONENT_KEYS` (`prefab.ts`) and an agent tool
spec in `src/agent/fields.ts` (`set_terrain`), as AGENTS.md's "Add a component type" describes.

**Steps:** heightfield data, rendering and collider; raycasts and navmesh; sculpt and paint tools with undo; foliage
scatter and drawing; a Lanternfall rebuild of the valley on terrain; benchmark row.

**Terrain, part 1 (done):** `terrain.ts`: the data and its `.terrain` file, the component, chunks with four levels and
skirts, `heightAt()`, `raycastLocal()`; a `'terrain'` collider shape (Rapier heightfield), terrain in `raycastScene`,
navmesh inputs and Foliage surfaces; saving; ＋ Add → Terrain, an inspector section and `set_terrain`. One change from
the design above: heights aren't read in a vertex-stage variant. Each chunk level is a CPU mesh, cached per edit, drawn
by renderers the Terrain owns outside the scene, so culling, batching, shadows, clustered lighting and TAA all apply
as they are; splat layers will need a material of their own either way.

**Terrain, part 2 (done): sculpting.** `Terrain.sculpt()` (raise, lower, smooth, flatten toward the stroke's starting
height), edits reported with their region so only touched chunks rebuild, and the editor's Sculpt tools (a brush shared
with Foliage painting; one undo step per stroke holding the changed rectangle's heights; the asset written as strokes
end).

**Terrain, part 3 (done): splat layers.** Up to four layers blended by painted weights (a byte per layer per grid point
in the `.terrain` file, version 2). The `terrain` variant: `fs_terrain` samples the splat map and the layer textures and
then lights the surface with the same code as every mesh (`shade()` is now sampling plus `lit()`), with a group 1 of the
terrain's own; the demo frame stayed pixel-identical through that split. The editor paints a layer with the shared
brush, one undo step per stroke.

**Terrain, part 4 (done): Lanternfall's valley on a terrain.** The 96 mesh chunks of the kit became one terrain asset
(256 cells over 1,536 m) with four layers painted by rule (grass, the terraces' mud, rock on steep ground, the shrine's
stone), a terrain collider, and the grass Foliage over it; the kit went from 1.26 MB to 2 KB. The benchmark flight
gained a low pass through the grass. 446–457 fps, CPU 1.9 ms (the chunk renderers and the terrain's upkeep add about
0.15 ms to `render > prepare`; each of the flight's 180 detail changes regroups the draw list), GPU 1.5 ms. Then a chunk
changing level stopped regrouping the draw list (`DrawList.swapMesh()` puts a lone renderer's new mesh into its
groups) and the chunk mesh cache lost its string keys: 498–563 fps, 1% low 132–163, CPU 1.6–1.7 ms.

**Foliage, done first (before terrain):** `Foliage` (`foliage.ts`) scatters its source object's mesh over the meshes of
its object instead of a terrain's density maps, so it works on any ground today and a terrain can be its surface later.
The GPU part (`foliageRenderer.ts`, `shaders/foliageCull.wgsl`) culls each Foliage's instances for the camera and the
cascades, thins them by distance, and writes the survivors as `Object`s with indirect draw arguments, so the mesh and
shadow pipelines draw them unchanged; one object bind group per view (its region at an aligned offset, an identity
instance list) avoids needing `indirect-first-instance`. `cullFoliage()` is its CPU reference, and the render test's
GPU and CPU sets matched exactly. In Lanternfall the 4,000 grass prefab instances became one Foliage of 49,920 tufts:
559 fps (was about 370 with the CPU half), CPU 1.5 ms (was 2.5), `cull + batch` 0.57 ms (was 1.4), foliage 0.04 ms of
CPU and 0.02 ms of GPU culling, and the scene file 404 KB (was 2.4 MB).

Then the rest of foliage: a painted density mask (a grid over the surface's bounds, run-length encoded in the scene;
the editor's Paint mode, a stroke per undo step), wind in the plain vertex stages (carried in the instance `Object`'s
`skin.xy`, so no variant), point/spot shadows (smaller regions per layer), an authored LOD level (near copies fill a
view's region from its start, far ones from its end, drawn through a backward instance list), and the drawn counts read
back. The terrain came after (above); automatic LOD chains for foliage are a loose end.

**Risks:** editing large heightmaps in the browser costs memory; chunked storage keeps undo regions small.

## Proposed additions

Both are done; they were proposed by Lanternfall's open questions.

**Fog (done):** exponential distance and height fog, `scene.fog` (saved in `settings.fog` when set): density, color,
start, height falloff above a base height, and how much covers the sky. Built differently from the first plan: each
shader fogs what it draws (meshes, terrain, foliage, particles, the sky pass) rather than the tonemap pass reading the
depth buffer, because blended meshes, particles and foliage don't write depth and would be fogged by what's behind
them. `Fog.amount()` is the closed form on the CPU, matched pixel for pixel in `tests/render`. Lanternfall's valley got
night mist; it costs about 0.02–0.05 ms of GPU and nothing on the CPU.

**HDR skies (done):** `.hdr` (Radiance RGBE) panoramas are image assets; `loaders/hdr.ts` decodes them (flat and
run-length scanlines) into `Texture.hdr`, which the renderer uploads as an `rgba16float` texture with averaged mips. The
sky pass and the environment capture needed no change: they already read the panorama as linear floats. Lanternfall's
night is a generated 2048 × 1024 panorama (430 KB run-length encoded): the old gradient, stars, and a moon of radiance
about 26 with a halo, where the moon light comes from. It costs nothing on the GPU per frame.

## Loose ends

Small things the design mentions that no step covered. None blocks anything; pick them up when a project asks.

- **A cache of LOD chains** (`.messier/cache/`): chains are rebuilt by `prepareLods()` each time a scene loads or the
  editor prewarms, about 0.6 s for 65,000 triangles, so only projects with big imported models would notice.
- **Automatic LOD for foliage:** a Foliage draws only its authored `lodSource` far level, not `meshLods()` chains.
- **Texture compression for every model:** `compressGlb()` leaves models with several buffers or meshopt-compressed
  geometry alone, so their textures stay as they are in compressed builds.
- **Meshopt encoding at build time:** left out on purpose, since the compressed project already roughly halves mesh
  data and an encoder would be a new dependency.
