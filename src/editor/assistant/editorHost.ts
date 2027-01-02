// The assistant's tools on the editor's open scene. Each tool call that changes something becomes one step in the
// editor's undo history, next to the user's own edits; panels refresh after it. Changes are refused while playing
// (they'd go to the play copy and vanish at Stop). Adds a screenshot tool, rendered offscreen from the editor's view
// or the game camera.
import {
  AudioSource, Camera, GameObject, audio, copyAction, input, instantiatePrefab, prefabFromObject, ScriptAsset, Script, setLayers2D, type AudioClip, type BusSettings,
  type InputAction, type Mesh, type QualityLevel, type Texture,
} from '../../engine';
import type { ChangeSet } from '../../agent/changes';
import { inputTarget, objectRef } from '../../agent/describe';
import { object, string } from '../../agent/schema';
import { runTool, SCENE_TOOLS, type AgentHost, type AgentTool, type AssetInfo, type Json, type ScriptProblem, type ScriptWriteResult, type ToolOutput } from '../../agent/tools';
import type { Editor } from '../editor';
import type { Command } from '../history';
import { kindOf } from '../project';
import type { ToolRunner } from '../../agent/llm/conversation';
import { playtestTools } from '../playtest/tools';
import { generateImageTool, type ImageSource } from './imageTool';
import { applyPose, POSE_INPUT } from '../../agent/animationTools';

/** Longest side of a screenshot sent to the model (larger ones cost more and get scaled down anyway). */
const SHOT_SIZE = 1024;

export class EditorAgent {
  /** Undo steps the assistant pushed, in order (for "undo this reply"). */
  readonly commands: Command[] = [];
  /** Ends the tool that is running, when the user stops the assistant. */
  private signal: AbortSignal | undefined;

  constructor(
    private readonly editor: Editor,
    /** Who makes the changes, for undo labels ("Assistant: set transform Cube"). */
    private readonly who: () => string = () => 'Assistant',
  ) {}

  /** The scene tools and the playtest ones, screenshot for models that see images, and generate_image with an account for it. */
  tools(vision: boolean, images: ImageSource | null = null): AgentTool[] {
    const tools = [...SCENE_TOOLS, ...playtestTools(this.editor, () => this.signal)];
    if (images) tools.push(generateImageTool(this.editor, images, () => this.signal));
    return vision ? [...tools, this.screenshotTool()] : tools;
  }

  runner(tools: AgentTool[], confirmDeletes: boolean): ToolRunner {
    return {
      tools,
      blocked: (tool) => (tool.mutates && this.editor.engine.playing ? 'The editor is playing, so changes would be lost at Stop. Ask the user to stop Play (Esc) first.' : null),
      question: (tool, input) => (confirmDeletes && tool.confirm ? tool.confirm(input, this.host()) : null),
      run: (tool, input, signal) => {
        this.signal = signal;
        return this.run(tool, input);
      },
    };
  }

  /** What the model is told with each message: the scene and the selection. */
  context(): string {
    const ed = this.editor;
    let count = 0;
    ed.scene.traverse(() => void count++);
    const sel = ed.selection.items;
    const selected = sel.slice(0, 6).map((o) => `${objectRef(o)} (#${o.id})`).join(', ');
    const name = ed.project.currentScene?.name ?? 'Scene';
    return `[Editor: scene "${name}" with ${count} object${count === 1 ? '' : 's'}${ed.engine.playing ? ', playing (changes are refused until Play stops)' : ''}. Selected: ${
      sel.length ? `${selected}${sel.length > 6 ? ` and ${sel.length - 6} more` : ''}` : 'nothing'
    }.]`;
  }

  private async run(tool: AgentTool, input: Json): Promise<ToolOutput> {
    const ed = this.editor;
    // A timeline preview poses objects: changes go to the saved pose.
    if (tool.mutates) ed.timeline.stopPreview();
    const { output, changes } = await runTool(tool, input, this.host());
    if (!changes.empty) {
      const refresh = () => ed.agentChanged();
      const command: Command = {
        label: `${this.who()}: ${label(tool, input)}`,
        undo: () => {
          changes.undo();
          refresh();
        },
        redo: () => {
          changes.redo();
          refresh();
        },
      };
      ed.history.push(command);
      this.commands.push(command);
      refresh();
    }
    if (output.select?.length) ed.selection.setMany(output.select.filter((o) => o.scene === ed.scene));
    return output;
  }

  /** The scene tools' view of the editor. */
  host(): AgentHost {
    const ed = this.editor;
    const pm = ed.project;
    return {
      kind: 'editor',
      scene: ed.scene,
      sceneName: pm.currentScene?.name ?? 'Scene',
      assetName: (id) => {
        const a = pm.project.getAsset(id);
        return a ? (a.path ?? a.name) : null;
      },
      assets: (): AssetInfo[] => pm.project.assets.map((a) => ({ id: a.id, name: a.name, path: a.path ?? null, kind: kindOf(a) })),
      texture: (id): Texture | null => pm.texture(id),
      sound: (id): AudioClip | null => pm.audioClip(id),
      mesh: (id, index): Mesh | null => pm.prefabs.mesh({ asset: id, index }),
      instantiate: (asset, warnings) => this.instantiate(asset, warnings),
      writeScript: (name, source, changes) => this.writeScript(name, source, changes),
      deleteScript: (name, changes) => this.deleteScript(name, changes),
      scriptProblems: (name): ScriptProblem[] =>
        (ed.scene.scripts.get(name)?.diagnostics ?? []).map((d) => ({
          severity: 'error',
          message: d.kind === 'runtime' ? `runtime: ${d.message}${d.object ? ` (on ${d.object})` : ''}` : d.message,
          ...(d.line ? { line: d.line, column: d.column } : {}),
        })),
      inputActions: () => pm.project.input.actions.map(copyAction),
      setInputActions: (actions, changes) => this.setInputActions(actions, changes),
      audioBuses: () => pm.project.audio.buses.map((b) => ({ ...b })),
      setAudioBuses: (buses, changes) => this.setAudioBuses(buses, changes),
      layers2D: () => [...pm.project.layers2D],
      setLayers2D: (layers, changes) => this.setLayers2D(layers, changes),
      quality: () => pm.project.quality,
      setQuality: (level, changes) => {
        const before = pm.project.quality;
        const apply = (l: QualityLevel) => {
          pm.project.quality = l;
          this.editor.build.refresh();
          pm.markChanged();
        };
        changes.custom(() => apply(level), () => apply(before));
        apply(level);
      },
      createPrefab: async (name, obj, warnings) => {
        // As with Create Prefab in the hierarchy, undo turns the object back and the asset stays.
        const asset = await pm.createPrefabAsset(name, prefabFromObject(obj, pm.prefabs, warnings));
        return { id: asset.id, name: asset.name, path: asset.path ?? null, kind: 'prefab' };
      },
      resources: pm.prefabs,
      writePrefab: async (id, data, changes) => {
        const asset = pm.project.getAsset(id);
        const before = pm.prefabs.prefab(id);
        if (!asset || !before) throw new Error(`There's no prefab asset ${id}`);
        changes.custom(() => void pm.writePrefab(asset, data), () => void pm.writePrefab(asset, before));
        await pm.writePrefab(asset, data);
      },
      animation: (id, index) => pm.prefabs.animation({ asset: id, index }),
      createAnimation: async (clip) => {
        // Like the timeline's ＋ Clip, the new file isn't taken back by undo: what used it is, and an unused clip is harmless.
        const asset = await pm.createAnimationAsset(clip);
        return { id: asset.id, name: asset.name, path: asset.path ?? null, kind: 'animation' };
      },
      writeAnimation: (id, clip, changes) => {
        const asset = pm.project.getAsset(id);
        const before = pm.animationClip(id);
        if (!asset || !before) throw new Error(`There's no animation asset ${id}`);
        pm.writeAnimation(asset, clip);
        changes.custom(() => pm.writeAnimation(asset, clip), () => pm.writeAnimation(asset, before));
      },
    };
  }

  /** The project's mixer buses, heard at once (the mixer dialog shows them through the project's change). */
  private setAudioBuses(buses: BusSettings[], changes: ChangeSet): void {
    const pm = this.editor.project;
    const before = pm.project.audio.buses;
    const apply = (list: BusSettings[]) => {
      pm.project.audio = { buses: list.map((b) => ({ ...b })) };
      audio.setBuses(pm.project.audio.buses);
      pm.markChanged();
    };
    changes.custom(() => apply(buses), () => apply(before));
    apply(buses);
  }

  /** The project's 2D layers, drawn by at once (the 2D Layers dialog shows them through the project's change). */
  private setLayers2D(layers: string[], changes: ChangeSet): void {
    const pm = this.editor.project;
    const before = pm.project.layers2D;
    const apply = (list: string[]) => {
      pm.project.layers2D = [...list];
      setLayers2D(list);
      this.editor.inspector.refresh();
      pm.markChanged();
    };
    changes.custom(() => apply(layers), () => apply(before));
    apply(layers);
  }

  /** The project's input actions, in use at once (the Input dialog shows them through the project's change). */
  private setInputActions(actions: InputAction[], changes: ChangeSet): void {
    const pm = this.editor.project;
    const before = pm.project.input.actions;
    const apply = (list: InputAction[]) => {
      pm.project.input = { actions: list.map(copyAction) };
      input.setActions(pm.project.input.actions);
      pm.markChanged();
    };
    changes.custom(() => apply(actions), () => apply(before));
    apply(actions);
  }

  private instantiate(asset: AssetInfo, warnings: string[]): GameObject | null {
    const pm = this.editor.project;
    if (asset.kind === 'model') {
      const obj = pm.instantiateModel(asset.id);
      if (!obj) warnings.push(`${asset.path ?? asset.name} didn't load, so it can't be placed`);
      return obj;
    }
    if (asset.kind === 'prefab') {
      const obj = instantiatePrefab(asset.id, this.editor.scene, pm.prefabs, warnings);
      if (!obj) warnings.push(`${asset.path ?? asset.name} can't be read, so it can't be placed`);
      return obj;
    }
    if (asset.kind === 'sound') {
      const clip = pm.audioClip(asset.id);
      if (!clip) {
        warnings.push(`${asset.path ?? asset.name} didn't load, so it can't be placed`);
        return null;
      }
      const obj = new GameObject(asset.name);
      obj.attachComponent(new AudioSource({ clip, spatial: false }));
      return obj;
    }
    warnings.push(`${asset.path ?? asset.name} is ${asset.kind === 'image' ? 'an image: use it as a texture or the sky' : 'not something to place'}`);
    return null;
  }

  /** Compiles first, so a script that doesn't compile changes nothing; then creates or replaces it (undoably). */
  private async writeScript(name: string, source: string, changes: ChangeSet): Promise<ScriptWriteResult> {
    const ed = this.editor;
    const lib = ed.scene.scripts;
    const existing = lib.get(name);
    const probe = new ScriptAsset(name, source);
    probe.library = lib;
    if (!probe.compile()) {
      return {
        created: !existing,
        rolledBack: true,
        problems: probe.diagnostics.map((d) => ({ severity: 'error', message: d.message, ...(d.line ? { line: d.line, column: d.column } : {}) })),
      };
    }
    const show = (asset: ScriptAsset) => {
      ed.compileScript(asset);
      ed.scripts.reloadSource(asset);
      ed.scripts.refresh();
    };
    if (existing) {
      const before = existing.source;
      const apply = (s: string) => {
        existing.source = s;
        show(existing);
      };
      apply(source);
      changes.custom(() => apply(source), () => apply(before));
    } else {
      const asset = new ScriptAsset(name, source);
      const index = lib.scripts.length;
      lib.add(asset);
      show(asset);
      changes.custom(
        () => {
          lib.add(asset, Math.min(index, lib.scripts.length));
          show(asset);
        },
        () => {
          lib.remove(asset);
          ed.scripts.refresh();
        },
      );
    }
    return { created: !existing, rolledBack: false, problems: [] };
  }

  /** Deletes a script and detaches it from this scene's objects (other scenes keep theirs until they're opened). */
  private async deleteScript(name: string, changes: ChangeSet): Promise<string[]> {
    const ed = this.editor;
    const lib = ed.scene.scripts;
    const asset = lib.get(name)!;
    let detached = 0;
    ed.scene.traverse((o) => {
      for (const b of o.behaviours) {
        if (b instanceof Script && b.asset === asset) {
          changes.detach(o, b);
          detached++;
        }
      }
    });
    const index = lib.scripts.indexOf(asset);
    lib.remove(asset);
    ed.scripts.refresh();
    changes.custom(
      () => {
        lib.remove(asset);
        ed.scripts.refresh();
      },
      () => {
        lib.add(asset, Math.min(index, lib.scripts.length));
        ed.scripts.refresh();
      },
    );
    return detached ? [`detached from ${detached} object${detached > 1 ? 's' : ''}`] : [];
  }

  screenshotTool(): AgentTool {
    return {
      name: 'screenshot',
      description:
        "Takes a picture of the scene to check how it looks: through the editor's view (view: editor, what the user sees, with the grid) " +
        "or through the game's camera (view: camera, what a player sees). With pose, an animator is posed at a time of one of its clips, " +
        'to check an animation frame by frame. Use it when the look matters, not after every change.',
      input: object({ view: string("editor or camera (default: camera for messier mcp's agents, else editor)", ['editor', 'camera']), pose: POSE_INPUT }),
      mutates: false,
      scoped: true,
      run: async (input) => {
        const p = input.pose as { object: string; clip?: string; time: number } | undefined;
        let problem = '';
        const pose = p
          ? () => {
              const posed = applyPose(this.editor.scene, p);
              if (typeof posed === 'string') problem = posed;
              return typeof posed === 'string' ? null : posed;
            }
          : undefined;
        const shot = await this.capture(input.view === 'camera' ? 'camera' : 'editor', pose);
        if (problem) return { text: problem, isError: true };
        const posed = p ? `, posed as ${p.clip ?? 'its first clip'} at ${p.time} s` : '';
        return { text: `${shot.width}×${shot.height} JPEG ${shot.what}${posed}`, image: { mediaType: 'image/jpeg', data: shot.data } };
      },
    };
  }

  /**
   * Renders the scene offscreen (without gizmos and helpers) and encodes it as a JPEG. `pose` changes the scene for the
   * picture only: it runs right before the frame is recorded (which happens before renderToPixels first awaits) and
   * what it returns right after, so no editor frame sees it.
   */
  async capture(view: 'editor' | 'camera', pose?: () => (() => void) | null): Promise<{ data: string; width: number; height: number; what: string }> {
    const ed = this.editor;
    const renderer = ed.engine.renderer;
    const canvas = renderer.canvas;
    const aspect = canvas.clientWidth > 0 && canvas.clientHeight > 0 ? canvas.clientWidth / canvas.clientHeight : 16 / 9;
    const width = Math.round(aspect >= 1 ? SHOT_SIZE : SHOT_SIZE * aspect);
    const height = Math.round(aspect >= 1 ? SHOT_SIZE / aspect : SHOT_SIZE);
    const camera = new Camera();
    let what: string;
    if (view === 'camera') {
      const cam = ed.scene.activeCamera();
      if (!cam?.camera) throw new Error('The scene has no active camera: add one with set_camera');
      ed.scene.updateMatrices();
      cam.camera.applyTo(camera, cam.worldMatrix);
      what = `through the game camera on ${objectRef(cam)}`;
    } else {
      const c = ed.camera;
      Object.assign(camera, {
        position: [...c.position],
        target: [...c.target],
        up: [...c.up],
        fovDeg: c.fovDeg,
        near: c.near,
        far: c.far,
        orthographic: c.orthographic,
        orthoSize: c.orthoSize,
      });
      what = "from the editor's view";
    }
    const render = () => {
      ed.scene.updateMatrices();
      return renderer.renderToPixels(ed.scene, camera, width, height, { grid: view === 'editor' && ed.engine.showGrid });
    };
    // A pose replaces a timeline preview for the picture: the timeline steps aside and previews again afterwards.
    const pending = pose
      ? ed.withRestPose(() => {
          const unpose = pose();
          try {
            return render();
          } finally {
            unpose?.();
            ed.scene.updateMatrices();
          }
        })
      : render();
    const px = await pending;
    for (let i = 3; i < px.length; i += 4) px[i] = 255;
    const out = document.createElement('canvas');
    out.width = width;
    out.height = height;
    const ctx = out.getContext('2d');
    if (!ctx) throw new Error("Couldn't encode the picture");
    ctx.putImageData(new ImageData(px, width, height), 0, 0);
    const url = out.toDataURL('image/jpeg', 0.85);
    return { data: url.slice(url.indexOf(',') + 1), width, height, what };
  }
}

/** A short undo label: the tool and what it acted on. */
function label(tool: AgentTool, input: Json): string {
  const target = inputTarget(input) ?? input.clip;
  const words = tool.name.replace(/_/g, ' ');
  return target ? `${words} ${String(target)}`.slice(0, 80) : words;
}
