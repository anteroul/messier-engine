<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/brand/messier-logo-white.svg" />
  <img alt="Messier Engine" src="public/brand/messier-logo.svg" width="420" />
</picture>

# Messier Engine

A browser-based 3D game engine written in TypeScript on **WebGPU**, with a built-in real-time scene editor. Make a
scene, script it in TypeScript, press Play, and ship the game as a single `index.html` that runs anywhere WebGPU does.
What changed in each version: [CHANGELOG.md](CHANGELOG.md). What's next: [the roadmap](docs/ROADMAP.md).

![Editor overview in the light theme: the Outpost example's walled arena of crates, barrels and cover walls under a dusk sky in the viewport, the hierarchy of walls, the scene settings in the inspector, and the kit's prefabs in the Assets panel](docs/screenshot.png)

## Features

- **Rendering:** forward PBR with the full glTF texture set, HDR, ACES tone mapping, bloom, MSAA or TAA, up to 128
  dynamic lights in view (the most relevant ones when there are more) with cascaded, point and spot shadows, gradient or panorama skies with image-based lighting,
  transparency, GPU particles, and 2D shapes and SDF text in the world or as a HUD.
- **Animation:** skinned meshes and morph targets on the GPU; an `Animator` with crossfades, layers, state machines,
  blend trees and root motion; a Timeline panel that keys and records clips with labels and events.
- **Physics** on [Rapier](https://rapier.rs): rigid bodies, five collider shapes, triggers, layers, joints with motors,
  a character controller, ray casts, CCD and water volumes.
- **Game systems:** input actions over keyboard, mouse, gamepads and touch; game UI widgets; navmeshes and
  pathfinding agents; an audio mixer with buses; tweens, timers and save data; async scene loading and streaming.
- **Editor:** hierarchy, inspector, gizmos, undo/redo, prefabs with variants and overrides, glTF and OBJ import, and a
  Play mode that restores the scene on Stop. Projects are plain folders that sync live with outside edits.
- **Scripting:** TypeScript behaviour scripts that compile as you type and hot-reload into a running scene, with types
  for VS Code.
- **Builds:** **Build** downloads the game as a `.zip` holding one self-contained `index.html` (itch.io, GitHub Pages,
  or straight from disk).
- **AI and automation:** an in-editor assistant, a `messier` command line (check, run headlessly, screenshot, build)
  and an MCP server for coding agents that works live in an open editor.
- **One runtime dependency:** Rapier (Apache 2.0; built games carry its license). The math, loaders, renderer and UI
  are all in this repo.

## Quick start

```sh
npm install
npm run dev        # then open http://localhost:5173
```

On NixOS, `nix run` does the same with Node.js 22 from the flake. The first visit opens the demo project: press
**Play** (`P`) to run it and `Esc` to stop. Building from source, Nix and the tests are covered on the
[Development](https://github.com/anteroul/messier-engine/wiki/Development) wiki page.

## Browser requirements

WebGPU needs a secure context. `localhost` counts as one.

| Browser | Notes |
| --- | --- |
| Chrome / Edge 113+ | Works out of the box on Windows, macOS and ChromeOS. |
| Chromium on Linux | Enable `chrome://flags/#enable-unsafe-webgpu`, or start it with `--enable-unsafe-webgpu --enable-features=Vulkan`. |
| Firefox 141+ | Enabled on Windows. On Linux/macOS set `dom.webgpu.enabled` in `about:config` (or use Nightly). |
| Safari 26+ | Supported. |

If WebGPU isn't available, the viewport shows an explanation instead of the scene.

## Documentation

| | |
| --- | --- |
| [Editor guide](https://github.com/anteroul/messier-engine/wiki/Editor-Guide) | Controls, projects and scenes, prefabs, builds, physics, sound, the timeline… |
| [The assistant](https://github.com/anteroul/messier-engine/wiki/Assistant) | Signing in to an AI provider and letting it change the scene |
| [Scripting basics](https://github.com/anteroul/messier-engine/wiki/Scripting-Basics) | Behaviour scripts and input |
| [Scripting API](docs/scripting.md) | The full reference: lifecycle, components, physics, 2D, sound, animation, UI… |
| [Command line and MCP](https://github.com/anteroul/messier-engine/wiki/Command-Line-and-MCP) | `messier check`, `run`, `screenshot`, `build`, and the MCP server for coding agents |
| [Using the engine in code](https://github.com/anteroul/messier-engine/wiki/Engine-in-Code) | Messier as a library, without the editor |
| [Formats and limitations](https://github.com/anteroul/messier-engine/wiki/Formats-and-Limitations) | What glTF, OBJ, audio, physics and scripts support |
| [Development](https://github.com/anteroul/messier-engine/wiki/Development) | Building from source, tests, project layout |
| [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md) | Sending changes; the architecture, invariants and workflows |

The [wiki](https://github.com/anteroul/messier-engine/wiki/) also lists the example projects.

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
