# Lanternfall: a showcase that pushes the renderer to its limits

**Status:** step 1 (greybox and baseline) done: `src/demos/lanternfall/`, `examples/Lanternfall/`, the first `BENCHMARK.md` row. Roadmap: the game built after Phase 4 ("The rule"), and the measuring stick for
Phase 5 (clustered lighting, LOD and compressed assets, GPU-driven culling, terrain).

Every example so far was built to fit what Messier can do. Lanternfall is built to go past it. It's a short, finished
game whose content is sized on purpose beyond today's limits (more lights than the renderer holds, more objects than
the CPU culls comfortably, a valley bigger than the shadow cascades cover), so that it shows where those limits are,
how they look when they're hit, and how much each Phase 5 item helps. It ships with a benchmark, so every Phase 5
change is measured against the same flight through the same valley.

## Goals

- **A real game, finished:** about ten minutes from the first lantern to dawn, with a goal, a way to fail, and a
  finale. A stress test nobody wants to play doesn't tell us what players will notice.
- **Every renderer feature at once:** cascaded and local shadows, many lights, image-based lighting, transparency, GPU
  particles, bloom and TAA, skinning, morph targets and 2D, in the same frames.
- **Past the limits, on purpose:** content counts are set above today's caps (below), and the game is built so it
  still works when they're hit, which is what makes the shortfall visible and measurable.
- **Numbers before and after:** a repeatable benchmark that records frame time, CPU and GPU pass times and renderer
  counters, run at each Phase 5 step.
- **A friction log:** every workaround the game needs goes into it, per the roadmap's rule; that list orders Phase 5.

Not goals: new engine features while building it (the game uses only what exists; what's missing goes into the friction
log), photorealism, or mobile performance (phones get a playable lower setting, not the targets below).

## The game

A night festival in a mountain valley. The lanterns along the river, up the rice terraces and around the hillside
shrine have gone out. Between nightfall and dawn, the player walks the valley and lights them again.

- **Lighting:** walk up to a lantern and hold the action key (E, gamepad A, or the on-screen button) for a moment. It
  glows, swings, and lights the ground around it.
- **Wind:** gusts sweep across the open terraces now and then (announced by sound and grass moving). Unprotected lanterns
  in their path go out unless the player has lit the wind screen beside them first. The shrine's lanterns are sheltered.
- **Sky lanterns:** each lantern cluster that is fully lit releases a few sky lanterns, which drift up and away and
  stay in the sky for the rest of the night, so the sky fills as the player makes progress.
- **Dawn:** the sky gradient moves from night to dawn over about ten minutes. At dawn the run ends: the score is the
  share of lanterns burning, and a valley that's at least 90% lit gets the fireworks finale over the shrine.
- **Controls:** a third-person walker (`CharacterController`) with a follow camera; keyboard and mouse, gamepad, and touch
  (a `VirtualStick` and a button). Save data keeps the best score.

## The valley

About 1.5 × 1 km, seen from a valley floor about 300 m below the shrine ridge, with a draw distance of about 800 m.

| Area | What's there | Stresses |
| --- | --- | --- |
| **River and bridges** | A winding river with wooden bridges, a lantern every few meters along both banks, koi in the ponds by the mill | Many lights in a line, skinned fish, a water surface lit only by the sky |
| **Rice terraces** | Stepped paddies up the valley side, low stone walls, thousands of grass tufts and stalks, lantern posts at the corners | Thousands of instances, wind (morph targets on the grass and paper), long shadow cascades |
| **Village** | Twenty houses with paper windows, washing lines strung with small lanterns, a festival crowd | Spot and point shadows close up, blended paper over lights, skinned characters |
| **Shrine** | Steps up the ridge, a gate, a bronze bell, rows of stone lanterns, the fireworks launch site | Metals and stone under the night sky's image-based light, the particle peak |
| **The sky** | A moonlit night panorama, fading to a gradient dawn; sky lanterns; fireworks | Image sky, rising emissive particles, bloom on many small bright points |

### Content budget

These are what the finished game holds. "Today's limit" is what the engine does now, from the source.

| | In the game | Today's limit |
| --- | --- | --- |
| Lanterns (each a point light when lit) | ~600 placed, 300–400 lit late in a good run | `MAX_LIGHTS` = 128 per frame: the lights in view, the most relevant (near or strong) past 128 (`selectLights()`); every lit pixel loops over all of them |
| Shadow-casting local lights | The lanterns nearest the player, the village's spot lights | 12 shadow layers: two point lights or twelve spots, nearest first (`MAX_LOCAL_SHADOW_LAYERS`) |
| Directional shadows | Moonlight over the whole valley | Up to 4 cascades over `shadowDistance` |
| Instances | ~15,000 (grass, stalks, stones, wall segments, roof tiles) | CPU frustum culling and batching of every `MeshRenderer` each frame (`DrawList.build`) |
| Triangles in view | 2–4 million | No LOD |
| Particles | Fireflies ~20k, sky lanterns ~500, fireworks peaks of 50k+ | 100,000 per system (`MAX_PARTICLES`), many systems |
| Blended objects | Paper lantern shades and windows, a few hundred in view | Sorted per object, not per triangle; blended objects cast no shadows |
| Sounds | A crackle per nearby lit lantern, wind, river, crowd, bell, fireworks | 32 voices; another one-shot replaces the oldest |
| Download | Valley kit, textures, music | Uncompressed textures and meshes |

## What it pushes, and what we expect to find

| Feature | How Lanternfall uses it | What we expect to break or show | Leads to |
| --- | --- | --- | --- |
| **Many lights** | 300+ lit lanterns | Past 128 in view, the least relevant lanterns go dark (far ones first; they may pop as the player walks); frame time grows with the light count everywhere on screen | Clustered forward lighting (Phase 5) |
| **Local shadows** | Lanterns and village spots near the player | Shadows pop on and off as the nearest-first budget moves with the player | Shadow budget and fading; maybe cached shadow maps |
| **Cascaded shadows** | One moon over 1.5 km | Either short shadow distance or blurry near shadows; distant terraces unshadowed | Tuning `shadowDistance`; whatever Phase 5 needs |
| **Transparency** | Paper shades over flames, paper windows | Sorting artifacts where shades overlap; paper that casts no shadow | Recorded; maybe opaque paper with emissive as the workaround |
| **GPU particles** | Fireflies, embers, sky lanterns, fireworks | Particle overdraw at the finale; whether TAA smears fast fireworks (particles don't write velocity) | Measured; particle sorting or LOD if needed |
| **Bloom and TAA** | Hundreds of small bright points, thin glowing strings | Shimmer (MSAA) or ghosting (TAA) on thin bright lines; bloom cost at full screen | Tuning; recorded |
| **Image-based lighting** | A night panorama lighting bronze, wet stone, lacquer | 8-bit panoramas can't hold a bright moon; reflections show only the sky | HDR skies (done: a night panorama with a bright moon) |
| **Skinning and morphs** | Koi, the crowd, grass and paper in the wind | Thousands of morphed instances | Measured |
| **Culling and batching** | 15,000 instances | CPU time in `DrawList.build` every frame | GPU-driven and occlusion culling (Phase 5) |
| **Ground** | The valley | No terrain: the ground is generated mesh chunks; no LOD on them | Terrain and foliage, LOD (Phase 5) |
| **Atmosphere** | A valley at night | No fog: distance is hard to read, far slopes look pasted on | Fog (done: night mist in the valley) |
| **Water** | River and ponds | `WaterVolume` is physics only; the surface is a mesh lit by the sky | Recorded |

The game must stay playable when these hit, so a frustration is something to write down, not a blocker. Where a
workaround is needed to ship (for example, choosing which 128 lanterns are lights), it goes in a script of the game,
named and commented as a workaround, and into the friction log.

## Measuring

- **Benchmark scene:** a `Benchmark` scene in the build plays a fixed 60-second camera flight through the valley at its
  busiest (late night, most lanterns lit, fireflies on, a fireworks burst at the end), with `Math.random` seeded.
  Its script turns `profiler.enabled` on and records frame time (average, 1% low, worst), the CPU sections and GPU pass
  times (`profiler.gpu`, where the adapter has `timestamp-query`), and the renderer counters (draw calls, instances,
  culled, lights, shadow casters, triangles, particle systems). It shows them on screen at the end and logs them as
  JSON.
- **Targets:** 60 fps at 1920 × 1080 on a mid-range desktop GPU (RTX 3060 / RX 6600 class), and 30 fps at 1280 × 720 on
  a recent integrated GPU (Iris Xe / Radeon 780M class), in the benchmark and in play. These are goals to measure against,
  not promises: the first run, before any Phase 5 work, is the baseline.
- **Record:** the results go into a table in the example's repository (`BENCHMARK.md`): date, Messier version, GPU,
  browser, the numbers above. One row per run, so each Phase 5 change shows its effect.

## How it's built

Like the other examples that live in the engine repository: generated, deterministic, played by a unit test.

- **Builder:** `buildLanternfallProject()` in `src/demos/lanternfall/` (engine-only), with fixed scene and asset ids;
  `npm run generate:lanternfall` writes `examples/Lanternfall/`, its own git repository.
- **Kit:** `public/models/lanternfall.glb`, a procedural kit (lanterns, posts, stone lanterns, terrace walls, houses,
  the gate and bell, bridges, grass tufts) from `scripts/generate-lanternfall-glb.mjs`, like the Outpost kit. Prefabs
  for each lantern type, placed by the builder through `scene.instantiate()`.
- **Ground:** valley chunks generated from a seeded heightfield, as meshes in the kit; this is the stand-in for terrain.
- **Scripts:** the walker and camera, lighting and wind, the lantern manager (which lanterns are lights), sky lanterns,
  dawn, the finale, and the benchmark flight. Lanterns are found by group (`addToGroup`), not by name.
- **Test:** `tests/unit/lanternfall.test.ts` plays it headlessly: walking to and lighting lanterns, a gust putting one
  out, a cluster releasing sky lanterns, dawn ending the run, the finale at 90%, the benchmark flight finishing; and
  fails while the folder is stale. Like the others, it can't measure performance; the benchmark does that in a browser.
- **Friction log:** `FRICTION.md` in the example's repository. Each entry: what was needed, the workaround, how much
  it cost, and which roadmap item (if any) would remove it.

## Plan

Each step ends with something that runs, and the benchmark from step 1 runs after every one.

1. **Greybox and baseline.** The valley ground, ~600 placeholder lanterns as point lights, grass instances, the moon,
   the benchmark flight. Record the first `BENCHMARK.md` row: this is the "before" for Phase 5.
2. **The kit.** Generated lanterns, houses, terraces, shrine; prefabs; materials and the night panorama.
3. **The game.** Walking, lighting, wind, sky lanterns, dawn, score, finale, save data; the unit test.
4. **Effects and sound.** Fireflies, embers, fireworks; the crowd and koi; ambient sound and music.
5. **Polish and write-up.** Tuning, a README, the friction log reviewed and turned into a proposed Phase 5 order.

## Open questions

- **Over the light cap:** settled for the selection: the renderer now keeps the most relevant 128 lights in view itself
  (it used to keep the first 128 added), so the game needs no workaround to pick them. What's left to record is how the
  far lanterns popping in and out looks, and the frame time with 128 lights on every pixel.
- **Fog** (done since): Lanternfall would benefit a lot from it, and it isn't on the roadmap. Add it to Phase 5, or leave it in the
  friction log?
- **HDR skies** (done since): the night needs a bright moon in an image sky, which 8-bit panoramas can't hold. Same question.
- **Sound voices:** 32 voices against hundreds of crackling lanterns. Probably a workaround (only the nearest few
  crackle); worth recording either way.
- **Phones:** a lower setting (fewer lights and particles, one cascade) to keep it playable, or desktop only?
