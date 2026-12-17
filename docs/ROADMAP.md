# Roadmap

Where Messier is going, in the order it gets built. Each phase unblocks the next: foundations come first because
later features build on them.

**Status:** `[x]` done · `[ ]` planned · `[?]` decision to make (settle it before the items that depend on it).

**The rule:** after each phase, build and finish a small game in Messier. Add nothing to the engine just for that
game; write down every workaround and frustration, and let that list order the next phase.

When you finish an item, tick it here in the same commit and note the version it shipped in once released. Link an
item to its design doc in `docs/design/` when it has one.

## Phase 0: Foundations (done)

- [x] Prefabs + versioned scene format (0.6.0)
- [x] Render pass / frame graph (0.6.0)
- [x] Shader variant system (0.7.0)
- [x] GPU + CPU profiling in the editor (0.7.0)
- [x] Frustum culling + instancing (0.7.0)

## Phase 1: Render quality (done)

- [x] Full PBR texture set: normal, metallic-roughness, occlusion, emissive (0.6.0; tangents derived per pixel)
- [x] Prefiltered IBL (split-sum) (0.9.0)
- [x] HDR render target + tonemap pass (0.6.0)
- [x] Post stack: bloom, TAA (0.9.0)
- [x] Cascaded shadows, spot and point shadows
- [x] Transparency sorting (blend modes, back-to-front batches)

## Phase 2: Animation (done)

- [x] GPU skinning + glTF animation clips
- [x] Blending, layers, animation state machine
- [x] [Timeline editor](design/timeline.md): edit-mode preview, `.anim` clip assets, any component field as a channel,
  labels and animation events, dope sheet with record mode (curve editor and cutscene sequencer later)
- [x] Morph targets
- [x] Root motion

## Phase 3: Physics

- [x] Implement Rapier for more advanced physics.
- [x] BVH broad phase (Rapier's)
- [x] Capsule, convex and mesh colliders
- [x] Triggers, collision layers, joints
- [x] Character controller
- [x] Continuous collision detection + buoyancy

## Phase 4: Game systems

- [x] Input actions: gamepad, touch
- [x] GPU particles + editor
- [x] Game UI system
- [x] Async loading + scene streaming
- [x] Audio mixer + buses
- [x] Save data, tweens, timers
- [x] Navmesh + pathfinding

## Phase 5: Scale

Plan: [design/phase-5-scale.md](design/phase-5-scale.md). Measured with [Lanternfall](design/lanternfall.md)'s
benchmark, whose greybox and baseline come first.

- [ ] Clustered forward lighting
- [ ] GPU-driven + occlusion culling
- [ ] LOD + compressed assets (KTX2 / meshopt)
- [ ] Terrain + foliage
- [?] Fog (distance and height): proposed addition
- [?] HDR skies (`.hdr` panoramas): proposed addition

## Phase 6: Platform

Plan: [design/phase-6-platform.md](design/phase-6-platform.md).

- [ ] Mobile quality tiers
- [ ] Docs, tutorials, templates
- [ ] Plugin / package system
- [ ] Networking: WebSocket, WebRTC
- [ ] Desktop export: Electron first, Tauri later
- [?] WebGL2 fallback: only if measured WebGPU coverage requires it

## Alongside: the command line and agent tools

What the `messier` command line, the MCP server and the editor's assistant can do (they share `src/agent/`). Items
here fill gaps as they turn up, next to whichever phase is under way.

- [x] Animation through the tools: create and edit `.anim` clips (channels and keyframes, labels, events), add clips
  to an Animator and remove them, and screenshot a pose at a time in a clip, so clips agents make show up and edit in
  the Timeline like any other

## Rough timing (solo)

| Phases | Estimate |
| --- | --- |
| 0–1 | 3–6 months |
| 2–3 | 6–9 months |
| 4–5 | a year or more |
