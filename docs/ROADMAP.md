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

## Phase 5: Scale (done)

Plan and measurements: [design/phase-5-scale.md](design/phase-5-scale.md) (its last section lists the loose ends).
Measured with [Lanternfall](design/lanternfall.md)'s benchmark: from about 140 fps (33 in the slowest 1%) to about 500
(120) on the same machine, with every lantern lighting.

- [x] Clustered forward lighting: up to 4,096 lights in view (0.16.0)
- [x] GPU-driven + occlusion culling (0.16.0)
- [x] LOD + compressed assets: automatic and hand-made levels of detail, KTX2 textures (and compressing them in builds),
  meshopt geometry, builds without physics when unused, split builds (0.16.0)
- [x] Terrain + foliage: sculpting and painted layers, scattered foliage with wind and a painted mask (0.16.0)
- [x] Fog (distance and height) (0.16.0)
- [x] HDR skies (`.hdr` panoramas) (0.16.0)

## Phase 6: Platform

Plan: [design/phase-6-platform.md](design/phase-6-platform.md).

- [x] Mobile quality tiers: `low`, `medium`, `high` and `auto`
- [ ] Docs, tutorials, templates
- [x] Graphics reporting: which graphics path a game got, for scripts and an optional report address
- [ ] Graphics coverage: WebGPU compatibility mode (OpenGL ES 3.1) for older
  Android phones
- [ ] Installable web games: a manifest, icons and an offline service worker, so a game goes on the home screen
- [ ] Plugin / package system
- [ ] WebGL2 fallback (decided: build it, as the `low` tier's backend behind a shared renderer interface; about one phone
  player in six or seven has no WebGPU)
- [ ] Networking: WebSocket, WebRTC
- [ ] Native export: desktop (Electron first, Tauri later), then iOS and Android apps in a web-view shell (after the
  WebGL2 fallback)

## Alongside: the command line and agent tools

What the `messier` command line, the MCP server and the editor's assistant can do (they share `src/agent/`). Items
here fill gaps as they turn up, next to whichever phase is under way.

- [x] Animation through the tools: create and edit `.anim` clips (channels and keyframes, labels, events), add clips
  to an Animator and remove them, and screenshot a pose at a time in a clip, so clips agents make show up and edit in
  the Timeline like any other
- [x] The assistant plays and checks what it makes, keeps its chats, copes with full context windows, shows costs and
  holds to spending limits, takes voice input, generates images, and signs in to xAI
- [x] A snapshot of the project before each assistant session
- [x] Ask before running the scripts of a project from elsewhere, which share the page with the assistant's API keys
- [x] The editor bridge's editor control, Play and pairing by hand (`docs/design/editor-bridge.md`)
- [x] Agent evals with a runner, reports and comparisons (`docs/design/agent-evals.md`)
- [ ] Generated 3D models: no provider the assistant signs in to makes them, so this needs another service or a
  generator of our own
- [ ] Optional: the editor's manual edits go through the same commands as the agent tools

## Rough timing (solo)

| Phases | Estimate |
| --- | --- |
| 0–1 | 3–6 months |
| 2–3 | 6–9 months |
| 4–5 | a year or more |
