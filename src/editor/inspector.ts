import {
  Animator,
  NAV_GEOMETRIES,
  NAV_INCLUDES,
  NAV_OBSTACLE_SHAPES,
  NavMeshAgent,
  NavMeshObstacle,
  NavMeshSurface,
  type NavGeometry,
  type NavInclude,
  type NavObstacleShape,
  MeshRenderer,
  meshLods,
  readAnimatorLayers,
  readAnimatorParameters,
  AudioClip,
  AudioSource,
  SFX_PRESETS,
  audio,
  mutateSfx,
  packSfx,
  type SfxPresetName,
  BEHAVIOURS,
  BODY_TYPES,
  CharacterController,
  JOINT_TYPES,
  WaterVolume,
  LODGroup,
  LOD_GROUP_FIELDS,
  ParticleSystem,
  Button,
  Toggle,
  Slider,
  VirtualStick,
  ProgressBar,
  TextField,
  Dropdown,
  Mask2D,
  Widget2D,
  FILL_ORIGINS,
  type FillOrigin,
  type Texture,
  PROGRESS_FIELDS,
  TEXT_FIELD_FIELDS,
  DROPDOWN_FIELDS,
  MASK2D_FIELDS,
  Layout2D,
  SceneStreamer,
  LAYOUT_ALIGNS,
  LAYOUT_DIRECTIONS,
  MAX_PARTICLES,
  PARTICLE_BLENDS,
  PARTICLE_SHAPES,
  PARTICLE_SPACES,
  Joint,
  LAYER_COUNT,
  resolvePath,
  type JointType,
  ANCHORS_2D,
  COLLIDER_SHAPES,
  MESH_SHAPES,
  SHAPE_KINDS_2D,
  SPACES_2D,
  Image2D,
  Shape2D,
  TEXT_ALIGNS,
  TEXT_BASELINES,
  Text2D,
  type Anchor2D,
  type ShapeKind2D,
  type Space2D,
  type TextAlign,
  type TextBaseline,
  type TextureSlot,
  BLEND_MODES,
  type BlendMode,
  DEG2RAD,
  PROJECTIONS,
  RAD2DEG,
  Script,
  SKY_MODES,
  ANTIALIASING_MODES,
  type Antialiasing,
  type SkyMode,
  createBehaviour,
  fitCollider,
  hexToLinear,
  hexToRgb,
  linearToHex,
  quat,
  relativePath,
  rgbToHex,
  vec3,
  type AudioVoice,
  type BodyType,
  type ColliderShape,
  type GameObject,
  type LightType,
  type LayoutAlign,
  type LayoutDirection,
  type ParticleBlend,
  type Renderer2D,
  type ParticleShape,
  type ParticleSpace,
  type Projection,
  type Vec3,
  type Vec4,
  ANIMATOR_FIELDS,
  AUDIO_SOURCE_FIELDS,
  BUTTON_FIELDS,
  CAMERA_FIELDS,
  CHARACTER_FIELDS,
  JOINT_FIELDS,
  LAYOUT2D_FIELDS,
  LIGHT_FIELDS,
  MATERIAL_FIELDS,
  NAV_AGENT_FIELDS,
  NAV_OBSTACLE_FIELDS,
  NAV_SURFACE_FIELDS,
  PARTICLE_FIELDS,
  POST_FIELDS,
  FOG_FIELDS,
  RIGID_BODY_FIELDS,
  IMAGE2D_FIELDS,
  SHAPE2D_FIELDS,
  SKY_FIELDS,
  SLIDER_FIELDS,
  STICK_FIELDS,
  STREAMER_FIELDS,
  TEXT2D_FIELDS,
  TOGGLE_FIELDS,
  WATER_FIELDS,
  FOLIAGE_FIELDS,
  Foliage,
  TERRAIN_FIELDS,
  SCULPT_TOOLS,
  TERRAIN_LAYERS,
  TERRAIN_LAYER_FIELDS,
  Terrain,
  TerrainLayer,
} from '../engine';
import type { Command } from './history';
import {
  button, checkboxRow, colorRow, el, numberInput, numberRow, rangeRow, rgbaRow, row, section, selectRow, sliderRow, textAreaRow, textRow, vec3Row,
  type Binding,
} from './ui';
import type { Editor } from './editor';
import { canPickFolders } from './folderIO';
import { ContextMenu, type MenuEntry } from './contextMenu';
import { kindOf } from './project';

// Which clip property each object row edits, by section title and row label: what the rows marked as animated are
// matched against. A row missing here is simply never marked.
const ANIMATED_ROWS: Record<string, Record<string, string>> = {
  Object: { Visible: 'active' },
  Transform: { Position: 'position', Rotation: 'rotation', Scale: 'scale' },
  Material: {
    'Base color': 'material.baseColor', Opacity: 'material.baseColor', Metallic: 'material.metallic', Roughness: 'material.roughness',
    Emissive: 'material.emissive', 'Emissive ×': 'material.emissiveStrength', 'Normal ×': 'material.normalScale',
    'Occlusion ×': 'material.occlusionStrength', Unlit: 'material.unlit', 'Double sided': 'material.doubleSided',
  },
  Light: {
    Color: 'light.color', Intensity: 'light.intensity', Range: 'light.range', 'Inner angle': 'light.innerAngle', 'Outer angle': 'light.outerAngle',
    'Cast shadows': 'light.castShadows',
  },
  Camera: { 'Field of view': 'camera.fovDeg', Size: 'camera.orthoSize', Near: 'camera.near', Far: 'camera.far', Priority: 'camera.priority' },
  'Shape 2D': {
    Order: 'shape2d.order', Width: 'shape2d.width', Height: 'shape2d.height', 'Corner radius': 'shape2d.cornerRadius', Sides: 'shape2d.sides',
    Closed: 'shape2d.closed', Filled: 'shape2d.filled', 'Fill color': 'shape2d.fillColor', 'Outline width': 'shape2d.strokeWidth',
    'Outline color': 'shape2d.strokeColor',
  },
  'Image 2D': {
    Order: 'image2d.order', Width: 'image2d.width', Height: 'image2d.height', Color: 'image2d.color', Region: 'image2d.region',
    'Border scale': 'image2d.borderScale', 'Flip X': 'image2d.flipX', 'Flip Y': 'image2d.flipY', Fill: 'image2d.fill',
  },
  'Text 2D': {
    Order: 'text2d.order', 'Font size': 'text2d.fontSize', Bold: 'text2d.bold', Color: 'text2d.color', 'Line height': 'text2d.lineHeight',
    'Wrap width': 'text2d.maxWidth', 'Outline width': 'text2d.outlineWidth', 'Outline color': 'text2d.outlineColor',
  },
  'Audio Source': {
    Volume: 'audioSource.volume', Pitch: 'audioSource.pitch', Loop: 'audioSource.loop', 'Play on start': 'audioSource.playOnStart',
    Spatial: 'audioSource.spatial', 'Min distance': 'audioSource.minDistance', 'Max distance': 'audioSource.maxDistance',
  },
  'Rigid Body': {
    Center: 'rigidBody.center', Size: 'rigidBody.halfExtents', Radius: 'rigidBody.radius', Height: 'rigidBody.height', Friction: 'rigidBody.friction',
    Bounciness: 'rigidBody.restitution', Mass: 'rigidBody.mass', 'Use gravity': 'rigidBody.useGravity', 'Linear damping': 'rigidBody.linearDamping',
    'Angular damping': 'rigidBody.angularDamping', Velocity: 'rigidBody.velocity', Trigger: 'rigidBody.isTrigger',
    Layer: 'rigidBody.layer', 'Collides with': 'rigidBody.collidesWith', 'Continuous (CCD)': 'rigidBody.ccd',
  },
  Button: {
    Order: 'button.order', Interactable: 'button.interactable', 'Font size': 'button.fontSize', Bold: 'button.bold', Width: 'button.width',
    Height: 'button.height', 'Corner radius': 'button.cornerRadius', Color: 'button.color', 'Text color': 'button.textColor',
  },
  Toggle: {
    Order: 'toggle.order', Interactable: 'toggle.interactable', Checked: 'toggle.checked', 'Font size': 'toggle.fontSize', Width: 'toggle.width',
    Height: 'toggle.height', Color: 'toggle.color', 'Text color': 'toggle.textColor', 'Check color': 'toggle.checkColor',
  },
  Slider: {
    Order: 'slider.order', Interactable: 'slider.interactable', Value: 'slider.value', Min: 'slider.min', Max: 'slider.max', Step: 'slider.step',
    Width: 'slider.width', Height: 'slider.height', Color: 'slider.color', 'Fill color': 'slider.fillColor', 'Handle color': 'slider.handleColor',
  },
  'Virtual Stick': {
    Order: 'virtualStick.order', Interactable: 'virtualStick.interactable', Radius: 'virtualStick.radius', Color: 'virtualStick.color',
    'Knob color': 'virtualStick.knobColor',
  },
  'Layout 2D': { Spacing: 'layout2d.spacing' },
  'Progress Bar': {
    Order: 'progressBar.order', Value: 'progressBar.value', Min: 'progressBar.min', Max: 'progressBar.max', Width: 'progressBar.width',
    Height: 'progressBar.height', Color: 'progressBar.color', 'Fill color': 'progressBar.fillColor',
  },
  'Text Field': { Order: 'textField.order', Interactable: 'textField.interactable', Width: 'textField.width', Height: 'textField.height', Color: 'textField.color' },
  Dropdown: { Order: 'dropdown.order', Interactable: 'dropdown.interactable', Value: 'dropdown.value', Width: 'dropdown.width', Color: 'dropdown.color' },
  'Mask 2D': { Width: 'mask2d.width', Height: 'mask2d.height' },
  'Scene Streamer': { Radius: 'sceneStreamer.radius' },
  'NavMesh Agent': {
    Speed: 'navMeshAgent.speed', Acceleration: 'navMeshAgent.acceleration', 'Angular speed': 'navMeshAgent.angularSpeed',
    'Stopping distance': 'navMeshAgent.stoppingDistance', 'Auto braking': 'navMeshAgent.autoBraking', 'Update position': 'navMeshAgent.updatePosition',
    'Update rotation': 'navMeshAgent.updateRotation', Avoidance: 'navMeshAgent.avoidance', Priority: 'navMeshAgent.avoidancePriority',
    'Base offset': 'navMeshAgent.baseOffset',
  },
  'NavMesh Obstacle': { Center: 'navMeshObstacle.center', Size: 'navMeshObstacle.size', Carve: 'navMeshObstacle.carve' },
  'Particle System': {
    Rate: 'particles.rate', Burst: 'particles.burst', Duration: 'particles.duration', Looping: 'particles.looping',
    'Play on start': 'particles.playOnStart', 'Max particles': 'particles.maxParticles', Radius: 'particles.radius',
    'Angle °': 'particles.angle', Size: 'particles.size', 'Box size': 'particles.box', Lifetime: 'particles.lifetime',
    Speed: 'particles.speed', 'End size ×': 'particles.endSize', 'Rotation °': 'particles.rotation', 'Spin °/s': 'particles.spin',
    Color: 'particles.color', 'Color 2': 'particles.color2', 'End color': 'particles.endColor', Intensity: 'particles.intensity',
    'Gravity ×': 'particles.gravity', Drag: 'particles.drag', Turbulence: 'particles.noise', 'Swirl size': 'particles.noiseScale',
    Stretch: 'particles.stretch',
  },
  'Water Volume': {
    Center: 'waterVolume.center', Size: 'waterVolume.halfExtents', Density: 'waterVolume.density', 'Linear drag': 'waterVolume.linearDrag',
    'Angular drag': 'waterVolume.angularDrag', Flow: 'waterVolume.flow',
  },
  'Character Controller': {
    Center: 'characterController.center', Radius: 'characterController.radius', Height: 'characterController.height',
    'Step height': 'characterController.stepHeight', 'Slope limit °': 'characterController.slopeLimit', 'Snap to ground': 'characterController.snapToGround',
    'Skin width': 'characterController.skinWidth', 'Push bodies': 'characterController.pushBodies', Mass: 'characterController.mass',
    Layer: 'characterController.layer', 'Collides with': 'characterController.collidesWith',
  },
  Joint: {
    'Connected to': 'joint.target', Anchor: 'joint.anchor', Axis: 'joint.axis', Limits: 'joint.useLimits', Min: 'joint.limitMin',
    Max: 'joint.limitMax', 'Motor speed': 'joint.motorSpeed', 'Motor force': 'joint.motorForce', Distance: 'joint.distance',
    Stiffness: 'joint.stiffness', Damping: 'joint.damping', 'Collide connected': 'joint.collideConnected',
  },
};

let jointListId = 0;

/** How often the animated marks are worked out again (they change when clips or the selection's animator do). */
const ANIMATED_REFRESH_MS = 250;

/** Changes to one row this close together are one undo step: a slider drag, a scrub, typing a number. */
const MERGE_EDITS_MS = 800;

type FieldValues = Record<string, unknown>;

/** The values of `fields` on `holder`, arrays copied. */
function readFields(holder: object, fields: readonly string[]): FieldValues {
  const h = holder as FieldValues;
  return Object.fromEntries(fields.map((f) => [f, Array.isArray(h[f]) ? [...(h[f] as unknown[])] : h[f]]));
}

function writeFields(holder: object, values: FieldValues): void {
  for (const [f, v] of Object.entries(values)) (holder as FieldValues)[f] = Array.isArray(v) ? [...v] : v;
}

const sameFields = (a: FieldValues, b: FieldValues) => JSON.stringify(a) === JSON.stringify(b);

/** Whether a texture is (the image of) asset `id`. */
const usesAsset = (t: Texture | null, id: string) => !!t?.ref && 'asset' in t.ref && t.ref.asset === id;

/** Property editor for the selected object (or scene settings when nothing is selected). */
export class InspectorPanel {
  private bindings: Binding[] = [];
  private target: GameObject | null | undefined = undefined;
  /** Cached euler angles so editing one axis doesn't re-normalise the others. */
  private euler: Vec3 = [0, 0, 0];
  private eulerSourceRot = quat.identity();
  private previewVoice: AudioVoice | null = null;
  // Rows that edit something a clip can animate, by that property, and when their marks were last worked out.
  private animatedRows: [HTMLElement, string][] = [];
  private animatedSig = '';
  private nextAnimated = 0;
  /** The last field edit's undo step, which edits of the same row soon after join. */
  private lastEdit: { holder: object; label: string; at: number; command: Command; after: FieldValues } | null = null;

  constructor(
    private readonly editor: Editor,
    private readonly container: HTMLElement,
  ) {}

  /** Rebuilds the panel for `obj` (null = scene settings). */
  show(obj: GameObject | null, force = false): void {
    if (obj === this.target && !force) return;
    this.target = obj;
    this.bindings = [];
    const sections = obj ? this.buildObject(obj) : this.buildScene();
    this.container.replaceChildren(...sections);
    this.tagAnimatableRows();
  }

  refresh(): void {
    this.show(this.target ?? null, true);
  }

  /** Pulls live values into the controls. Called every frame. */
  sync(): void {
    for (const b of this.bindings) b.sync();
    if (performance.now() >= this.nextAnimated) {
      this.nextAnimated = performance.now() + ANIMATED_REFRESH_MS;
      this.markAnimated();
    }
  }

  /** Notes which property each row of the object's sections edits (see ANIMATED_ROWS; behaviour rows by parameter). */
  private tagAnimatableRows(): void {
    this.animatedRows = [];
    this.animatedSig = '';
    this.nextAnimated = 0;
    if (!this.target) return;
    for (const sec of this.container.querySelectorAll<HTMLElement>('.section')) {
      const title = sec.querySelector('.section-header > span')?.textContent ?? '';
      const labels = ANIMATED_ROWS[title];
      if (labels || title === 'Morph Targets') {
        for (const row of sec.querySelectorAll<HTMLElement>('.section-body > .row')) {
          // Every morph target row is a part of the one property.
          const p = labels ? labels[row.querySelector('.row-label')?.textContent ?? ''] : 'morphWeights';
          if (p) this.animatedRows.push([row, p]);
        }
      }
      for (const box of sec.querySelectorAll<HTMLElement>('.behaviour')) {
        const type = (box.querySelector('.behaviour-header > span')?.textContent ?? '').replace(/\.ts$/, '');
        for (const row of box.querySelectorAll<HTMLElement>(':scope > .row')) {
          this.animatedRows.push([row, `${type}.${row.querySelector('.row-label')?.textContent ?? ''}`]);
        }
      }
    }
  }

  /**
   * Marks the rows a clip of the selection's animator (its own or an ancestor's) animates: in Play and during a
   * timeline preview they show the clip's values, and edits to them don't last unless the timeline records them.
   */
  private markAnimated(): void {
    const obj = this.target;
    if (!obj || !this.animatedRows.length) return;
    let animator: Animator | null = null;
    for (let o: GameObject | null = obj; o && !animator; o = o.parent) animator = o.getComponent(Animator);
    const path = animator ? relativePath(animator.gameObject, obj) : null;
    const clips = new Map<string, string[]>();
    if (animator && path !== null) {
      for (const c of animator.clips) {
        for (const ch of c.channels) {
          if (ch.path !== path) continue;
          const list = clips.get(ch.property) ?? [];
          if (!list.includes(c.name)) list.push(c.name);
          clips.set(ch.property, list);
        }
      }
    }
    const recording = !!animator && this.editor.timeline.isRecording && this.editor.timeline.target === animator;
    const sig = JSON.stringify([...clips, recording]);
    if (sig === this.animatedSig) return;
    this.animatedSig = sig;
    for (const [row, property] of this.animatedRows) {
      const names = clips.get(property);
      row.classList.toggle('animated', !!names);
      row.classList.toggle('recording', !!names && recording);
      const label = row.querySelector<HTMLElement>('.row-label');
      if (!label) continue;
      if (names) {
        label.title = `Animated by ${animator!.gameObject.name}'s animator (${names.join(', ')}). ` +
          (recording ? 'Recording: edits become keys at the playhead.' : 'Play and the timeline show the clip\'s value; record in the timeline to change it.');
      } else label.removeAttribute('title');
    }
  }

  /**
   * Wraps a row's setter so each edit is an undo step: `fields` (the saved ones of `holder`) before and after. Edits of
   * the same row in quick succession join the step, as long as nothing else went into the history in between. While
   * the timeline records, edits become keys, which are undo steps of their own.
   */
  private undoable<A extends unknown[]>(holder: object, fields: readonly string[], label: string, set: (...args: A) => void): (...args: A) => void {
    return (...args) => {
      const ed = this.editor;
      if (ed.timeline.isRecording) return set(...args);
      const now = performance.now();
      const last = this.lastEdit;
      const joins = !!last && last.holder === holder && last.label === label && now - last.at < MERGE_EDITS_MS && ed.history.endsWith([last.command]);
      const before = joins ? null : readFields(holder, fields);
      set(...args);
      const after = readFields(holder, fields);
      if (joins && last) {
        last.after = after;
        last.at = now;
        return;
      }
      if (!before || sameFields(before, after)) return;
      const apply = (values: FieldValues) => {
        writeFields(holder, values);
        // The panels show it (a name in the hierarchy; a type or blend change shows other rows).
        ed.agentChanged();
      };
      const entry = { holder, label, at: now, after, command: null as unknown as Command };
      entry.command = { label: `Edit ${label}`, undo: () => apply(before), redo: () => apply(entry.after) };
      ed.history.push(entry.command);
      this.lastEdit = entry;
    };
  }

  private add(...bs: (Binding | Binding[])[]): void {
    for (const b of bs) this.bindings.push(...(Array.isArray(b) ? b : [b]));
  }

  // -------------------------------------------------------------------------

  private buildScene(): HTMLElement[] {
    const scene = this.editor.scene;
    const engine = this.editor.engine;
    const pm = this.editor.project;
    const project = section('Project');
    const projectName = textRow('Name', () => pm.project.name, (v) => pm.renameProject(v));
    const sceneName = textRow('Scene', () => pm.currentScene?.name ?? '', (v) => pm.renameScene(pm.sceneId, v));
    const assets = pm.project.referencedAssets();
    const bytes = assets.reduce((n, a) => n + a.files.reduce((m, f) => m + f.bytes.byteLength, 0), 0);
    project.body.append(
      projectName.row,
      sceneName.row,
      row('', button('New scene', () => void pm.newScene(), 'btn btn-small'), button('Delete scene', () => void pm.deleteScene(pm.sceneId), 'btn btn-small delete-scene')),
      el('p', {
        class: 'hint',
        text: `${pm.project.scenes.length} scene${pm.project.scenes.length === 1 ? '' : 's'}, ${assets.length} imported asset${assets.length === 1 ? '' : 's'} (${formatBytes(bytes)}). ` +
          (pm.folderName
            ? `Saved in the folder ${pm.folderName} as you work. Files added to its assets/ folder show up in Assets.`
            : 'Kept in this browser as you work. Save (Ctrl+S) to put it in a project folder' +
              (canPickFolders() ? '.' : ': this browser can\'t write folders, so it downloads a .zip of one.')),
      }),
    );
    this.add(projectName.binding, sceneName.binding);
    const env = section('Environment');
    const envFields = ['exposure', 'shadowDistance', 'shadowCascades', 'uiHeight', 'uiWidth'];
    const exposure = sliderRow('Exposure', () => scene.exposure, this.undoable(scene, envFields, 'scene exposure', (v) => (scene.exposure = v)), 0.1, 4, 0.05);
    const shadow = numberRow('Shadows to', () => scene.shadowDistance, this.undoable(scene, envFields, 'scene shadows to', (v) => (scene.shadowDistance = v)), { step: 5, min: 1, max: 2000 });
    const cascades = sliderRow('Cascades', () => scene.shadowCascades, this.undoable(scene, envFields, 'scene cascades', (v) => (scene.shadowCascades = v)), 1, 4, 1);
    const grid = checkboxRow('Show grid', () => engine.showGrid, (v) => (engine.showGrid = v));
    const uiHeight = numberRow('UI height', () => scene.uiHeight, this.undoable(scene, envFields, 'scene ui height', (v) => (scene.uiHeight = v)), { step: 10, min: 0, max: 10000, precision: 0 });
    uiHeight.row.title = 'Screen-space 2D (HUD, UI) is laid out for a view this many pixels tall and scaled to the real one; 0: not scaled';
    const uiWidth = numberRow('UI width', () => scene.uiWidth, this.undoable(scene, envFields, 'scene ui width', (v) => (scene.uiWidth = v)), { step: 10, min: 0, max: 10000, precision: 0 });
    uiWidth.row.title = 'The width of that view: the UI is also kept within the real width (the smaller scale wins), so a landscape layout fits a portrait phone; 0: only the height scales it';
    env.body.append(exposure.row, shadow.row, cascades.row, grid.row, uiHeight.row, uiWidth.row);
    this.add(exposure.binding, shadow.binding, cascades.binding, grid.binding, uiHeight.binding, uiWidth.binding);
    const skySection = this.buildSky();
    const postSection = this.buildPost();
    const fogSection = this.buildFog();

    const physics = section('Physics');
    const gravity = vec3Row('Gravity', () => scene.physics.gravity, this.undoable(scene.physics, ['gravity', 'iterations'], 'physics gravity', (v) => (scene.physics.gravity = v)), { step: 0.1 });
    const iterations = numberRow('Iterations', () => scene.physics.iterations, this.undoable(scene.physics, ['gravity', 'iterations'], 'physics iterations', (v) => (scene.physics.iterations = Math.round(v))), { step: 1, min: 1, max: 50, precision: 0 });
    physics.body.append(gravity.row, iterations.row);
    this.add(gravity.bindings, iterations.binding);

    const info = section('Scene');
    let objects = 0, lights = 0, cameras = 0;
    scene.traverse((o) => {
      objects++;
      if (o.light) lights++;
      if (o.camera) cameras++;
    });
    info.body.append(
      el('p', { class: 'hint', text: `${objects} objects, ${lights} lights, ${cameras} camera${cameras === 1 ? '' : 's'}.` }),
      el('p', { class: 'hint', text: 'Select an object in the viewport or hierarchy to edit it. Drop .glb / .gltf / .obj files onto the viewport to import.' }),
    );
    return [project.root, skySection, env.root, postSection, fogSection, physics.root, info.root];
  }

  /** Sky and ambient light: the rows depend on the sky mode. */
  private buildPost(): HTMLElement {
    const post = this.editor.scene.post;
    const s = section('Post processing');
    const items = [
      selectRow('Antialiasing', [...ANTIALIASING_MODES], () => post.antialiasing, this.undoable(post, POST_FIELDS, 'post processing antialiasing', (v) => (post.antialiasing = v as Antialiasing))),
      sliderRow('Bloom', () => post.bloom, this.undoable(post, POST_FIELDS, 'post processing bloom', (v) => (post.bloom = v)), 0, 2, 0.01),
      sliderRow('Threshold', () => post.bloomThreshold, this.undoable(post, POST_FIELDS, 'post processing threshold', (v) => (post.bloomThreshold = v)), 0, 4, 0.05),
      sliderRow('Scatter', () => post.bloomScatter, this.undoable(post, POST_FIELDS, 'post processing scatter', (v) => (post.bloomScatter = v)), 0, 1, 0.01),
    ];
    items[0].row.querySelector('select')?.classList.add('post-antialiasing');
    for (const r of items) {
      s.body.append(r.row);
      this.add(r.binding);
    }
    s.body.append(el('p', {
      class: 'hint',
      text: 'MSAA keeps edges sharp; TAA also smooths shimmering highlights and textures, a little softer. Bloom makes light brighter than the threshold glow.',
    }));
    return s.root;
  }

  /** Distance and height fog. */
  private buildFog(): HTMLElement {
    const fog = this.editor.scene.fog;
    const s = section('Fog');
    const edit = (label: string, apply: (v: number) => void) => this.undoable(fog, FOG_FIELDS, `fog ${label}`, apply);
    const items = [
      numberRow('Density', () => fog.density, edit('density', (v) => (fog.density = Math.max(0, v))), { step: 0.001, min: 0, max: 1, precision: 4 }),
      colorRow('Color', () => linearToHex(fog.color), this.undoable(fog, FOG_FIELDS, 'fog color', (hex) => (fog.color = hexToLinear(hex)))),
      numberRow('Start', () => fog.start, edit('start', (v) => (fog.start = Math.max(0, v))), { step: 1, min: 0, max: 100000 }),
      numberRow('Height falloff', () => fog.heightFalloff, edit('height falloff', (v) => (fog.heightFalloff = Math.max(0, v))), { step: 0.005, min: 0, max: 10, precision: 3 }),
      numberRow('Height', () => fog.height, edit('height', (v) => (fog.height = v)), { step: 1 }),
      sliderRow('Sky', () => fog.sky, edit('sky', (v) => (fog.sky = v)), 0, 1, 0.01),
    ];
    items[0].row.querySelector('input')?.classList.add('fog-density');
    for (const r of items) {
      s.body.append(r.row);
      this.add(r.binding);
    }
    s.body.append(el('p', {
      class: 'hint',
      text: 'Density 0 turns fog off. A height falloff keeps it low, in valleys. A flat-color background isn\'t fogged: give it the fog\'s color, or use a gradient sky.',
    }));
    return s.root;
  }

  private buildSky(): HTMLElement {
    const ed = this.editor;
    const sky = ed.scene.sky;
    const scene = ed.scene;
    const s = section('Sky');
    const mode = selectRow('Sky', [...SKY_MODES], () => sky.mode, this.undoable(sky, SKY_FIELDS, 'sky sky', (v) => {
      sky.mode = v as SkyMode;
      this.refresh();
    }));
    mode.row.querySelector('select')?.classList.add('sky-mode');
    s.body.append(mode.row);
    this.add(mode.binding);
    const rows = (...items: { row: HTMLElement; binding?: Binding; bindings?: Binding[] }[]) => {
      for (const r of items) {
        s.body.append(r.row);
        this.add(r.binding ?? [], r.bindings ?? []);
      }
    };
    const lighting = sliderRow('Sky light ×', () => sky.lighting, this.undoable(sky, SKY_FIELDS, 'sky sky light ×', (v) => (sky.lighting = v)), 0, 3, 0.01);
    if (sky.mode === 'color') {
      rows(
        colorRow('Background', () => rgbToHex(scene.background), this.undoable(scene, ['background', 'ambientColor', 'ambientIntensity'], 'scene background', (hex) => (scene.background = hexToRgb(hex)))),
        colorRow('Ambient', () => linearToHex(scene.ambientColor), this.undoable(scene, ['background', 'ambientColor', 'ambientIntensity'], 'scene ambient', (hex) => (scene.ambientColor = hexToLinear(hex)))),
        sliderRow('Ambient ×', () => scene.ambientIntensity, this.undoable(scene, ['background', 'ambientColor', 'ambientIntensity'], 'scene ambient ×', (v) => (scene.ambientIntensity = v)), 0, 2, 0.01),
      );
      s.body.append(el('p', { class: 'hint', text: 'A flat background. A gradient or image sky also lights the scene: metals reflect it.' }));
    } else if (sky.mode === 'gradient') {
      rows(
        colorRow('Top', () => linearToHex(sky.top), this.undoable(sky, SKY_FIELDS, 'sky top', (hex) => (sky.top = hexToLinear(hex)))),
        colorRow('Horizon', () => linearToHex(sky.horizon), this.undoable(sky, SKY_FIELDS, 'sky horizon', (hex) => (sky.horizon = hexToLinear(hex)))),
        colorRow('Ground', () => linearToHex(sky.ground), this.undoable(sky, SKY_FIELDS, 'sky ground', (hex) => (sky.ground = hexToLinear(hex)))),
        sliderRow('Sun size', () => sky.sunSize, this.undoable(sky, SKY_FIELDS, 'sky sun size', (v) => (sky.sunSize = v)), 0, 10, 0.1),
        sliderRow('Sun glow', () => sky.sunGlow, this.undoable(sky, SKY_FIELDS, 'sky sun glow', (v) => (sky.sunGlow = v)), 0, 2, 0.01),
        lighting,
      );
      s.body.append(el('p', { class: 'hint', text: 'The sun sits opposite the shadow-casting (or first) directional light, in its color. Rotate the light to move it.' }));
    } else {
      const name = el('span', { class: 'tex-name sky-image-name', text: sky.texture?.name ?? 'none' });
      const input = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,.hdr,.ktx2', hidden: true });
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';
        const texture = file ? await ed.importImage(file) : null;
        if (texture) ed.setSkyImage(texture);
      });
      s.body.append(el('div', { class: 'row' }, [
        el('label', { class: 'row-label', text: 'Image' }),
        el('div', { class: 'row-controls' }, [name, button('Load…', () => input.click(), 'btn btn-small sky-load'), input]),
      ]));
      rows(
        sliderRow('Rotation', () => sky.rotation, this.undoable(sky, SKY_FIELDS, 'sky rotation', (v) => (sky.rotation = v)), 0, 360, 1),
        numberRow('Brightness', () => sky.intensity, this.undoable(sky, SKY_FIELDS, 'sky brightness', (v) => (sky.intensity = v)), { step: 0.05, min: 0, max: 100 }),
        lighting,
      );
      s.body.append(el('p', {
        class: 'hint',
        text: sky.texture
          ? 'An equirectangular (2:1) panorama. Drop one on the viewport to replace it.'
          : 'No image yet: Load… an equirectangular (2:1) panorama or drop one on the viewport. Until then the gradient shows.',
      }));
    }
    return s.root;
  }

  private buildObject(obj: GameObject): HTMLElement[] {
    const out: HTMLElement[] = [];
    const ed = this.editor;
    const prefab = this.buildPrefab(obj);
    if (prefab) out.push(prefab);

    // --- Object
    const general = section('Object');
    const name = textRow('Name', () => obj.name, this.undoable(obj, ['name', 'visible'], 'object name', (v) => {
      obj.name = v || 'GameObject';
      ed.hierarchy.markDirty();
    }));
    const visible = checkboxRow('Visible', () => obj.visible, this.undoable(obj, ['name', 'visible'], 'object visible', (v) => {
      obj.visible = v;
      ed.hierarchy.markDirty();
    }));
    general.body.append(name.row, visible.row);
    this.add(name.binding, visible.binding);
    if (obj.mesh) {
      const shadows = checkboxRow('Cast shadows', () => obj.castShadows, this.undoable(obj, ['castShadows'], 'object cast shadows', (v) => (obj.castShadows = v)));
      const skin = obj.mesh.skin ? `, skinned to ${obj.mesh.skin.jointCount} joints` : '';
      const morph = obj.mesh.morph?.count ? `, ${obj.mesh.morph.count} morph target${obj.mesh.morph.count > 1 ? 's' : ''}` : '';
      const renderer = obj.getComponent(MeshRenderer)!;
      const lod = checkboxRow('Level of detail', () => renderer.lod, this.undoable(renderer, ['lod'], 'object level of detail', (v) => {
        renderer.lod = v;
        this.refresh();
      }));
      lod.row.querySelector('input')?.classList.add('object-lod');
      // The chain's triangle counts once it's on (building it is what turning it on costs anyway).
      const chain = renderer.lod ? meshLods(obj.mesh) : [];
      const levels = renderer.lod ? (chain.length ? `, levels of detail ${chain.map((m) => m.triangleCount).join(' / ')} tris` : ', no levels of detail (too small, hard-edged, skinned or morphing)') : '';
      general.body.append(shadows.row, lod.row, el('p', { class: 'hint', text: `Mesh: ${obj.mesh.name} — ${obj.mesh.vertexCount} verts, ${obj.mesh.triangleCount} tris${skin}${morph}${levels}` }));
      this.add(shadows.binding, lod.binding);
    }
    out.push(general.root);

    // --- Morph targets: a weight per target, read through the live array (animations write into it).
    const renderer = obj.getComponent(MeshRenderer);
    const targets = renderer?.mesh?.morph;
    if (renderer && targets?.count) {
      const morphs = section('Morph Targets');
      targets.names.forEach((name, i) => {
        const r = sliderRow(name, () => renderer.syncMorphWeights()[i] ?? 0, this.undoable(renderer, ['morphWeights'], `morph target ${String(name).toLowerCase()}`, (v) => (renderer.syncMorphWeights()[i] = v)), 0, 1, 0.01);
        morphs.body.append(r.row);
        this.add(r.binding);
      });
      out.push(morphs.root);
    }

    // --- Transform
    const transform = section('Transform', button('Reset', () => ed.resetTransform(obj), 'btn btn-small'));
    const editOpts = { onBegin: () => ed.beginTransformEdit(obj), onCommit: () => ed.commitTransformEdit(obj) };
    const pos = vec3Row('Position', () => obj.transform.position, (v) => (obj.transform.position = v), { step: 0.1, ...editOpts });
    const rot = vec3Row(
      'Rotation',
      () => {
        if (!quatEquals(obj.transform.rotation, this.eulerSourceRot)) {
          this.euler = obj.transform.getEulerDeg();
          this.eulerSourceRot = quat.clone(obj.transform.rotation);
        }
        return this.euler;
      },
      (v) => {
        this.euler = v;
        obj.transform.setEulerDeg(v[0], v[1], v[2]);
        this.eulerSourceRot = quat.clone(obj.transform.rotation);
      },
      { step: 1, precision: 2, ...editOpts },
    );
    const scl = vec3Row('Scale', () => obj.transform.scale, (v) => (obj.transform.scale = v), { step: 0.05, ...editOpts });
    transform.body.append(pos.row, rot.row, scl.row);
    this.add(pos.bindings, rot.bindings, scl.bindings);
    out.push(transform.root);

    // --- Material
    const mat = obj.material;
    if (mat) {
      const s = section('Material');
      const color = colorRow('Base color', () => linearToHex([mat.baseColor[0], mat.baseColor[1], mat.baseColor[2]]), this.undoable(mat, MATERIAL_FIELDS, 'material base color', (hex) => {
        const c = hexToLinear(hex);
        mat.baseColor = [c[0], c[1], c[2], mat.baseColor[3]];
      }));
      const metallic = sliderRow('Metallic', () => mat.metallic, this.undoable(mat, MATERIAL_FIELDS, 'material metallic', (v) => (mat.metallic = v)), 0, 1);
      const roughness = sliderRow('Roughness', () => mat.roughness, this.undoable(mat, MATERIAL_FIELDS, 'material roughness', (v) => (mat.roughness = v)), 0, 1);
      const emissive = colorRow('Emissive', () => linearToHex(mat.emissive), this.undoable(mat, MATERIAL_FIELDS, 'material emissive', (hex) => (mat.emissive = hexToLinear(hex))));
      const emissiveStrength = numberRow('Emissive ×', () => mat.emissiveStrength, this.undoable(mat, MATERIAL_FIELDS, 'material emissive ×', (v) => (mat.emissiveStrength = v)), { step: 0.1, min: 0, max: 100 });
      const unlit = checkboxRow('Unlit', () => mat.unlit, this.undoable(mat, MATERIAL_FIELDS, 'material unlit', (v) => (mat.unlit = v)));
      const doubleSided = checkboxRow('Double sided', () => mat.doubleSided, this.undoable(mat, MATERIAL_FIELDS, 'material double sided', (v) => (mat.doubleSided = v)));
      const blend = selectRow('Blend', [...BLEND_MODES], () => mat.blend, this.undoable(mat, MATERIAL_FIELDS, 'material blend', (v) => {
        mat.blend = v as BlendMode;
        this.refresh();
      }));

      // Each texture slot: Load… imports an image as a project asset (so the scene saves with it); setTexture rebuilds the panel.
      const texRow = (label: string, slot: TextureSlot) => {
        const input = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,.hdr,.ktx2', hidden: true });
        input.addEventListener('change', async () => {
          const file = input.files?.[0];
          if (!file) return;
          input.value = '';
          const texture = await ed.importImage(file);
          if (texture) ed.setTexture(obj, texture, slot);
        });
        return el('div', { class: 'row' }, [
          el('label', { class: 'row-label', text: label }),
          el('div', { class: 'row-controls' }, [
            el('span', { class: 'tex-name', text: mat[slot]?.name ?? 'none' }),
            button('Load…', () => input.click(), 'btn btn-small'),
            button('✕', () => mat[slot] && ed.setTexture(obj, null, slot), 'btn btn-small'),
            input,
          ]),
        ]);
      };
      s.body.append(el('p', { class: 'hint', text: mat.name }), color.row, texRow('Texture', 'baseColorTexture'), metallic.row, roughness.row);
      s.body.append(texRow('Metal/rough', 'metallicRoughnessTexture'), texRow('Normal map', 'normalTexture'));
      if (mat.normalTexture) {
        const normalScale = sliderRow('Normal ×', () => mat.normalScale, this.undoable(mat, MATERIAL_FIELDS, 'material normal ×', (v) => (mat.normalScale = v)), 0, 2, 0.01);
        s.body.append(normalScale.row);
        this.add(normalScale.binding);
      }
      s.body.append(texRow('Occlusion', 'occlusionTexture'));
      if (mat.occlusionTexture) {
        const occlusionStrength = sliderRow('Occlusion ×', () => mat.occlusionStrength, this.undoable(mat, MATERIAL_FIELDS, 'material occlusion ×', (v) => (mat.occlusionStrength = v)), 0, 1, 0.01);
        s.body.append(occlusionStrength.row);
        this.add(occlusionStrength.binding);
      }
      s.body.append(emissive.row, emissiveStrength.row, texRow('Emissive map', 'emissiveTexture'), unlit.row, doubleSided.row, blend.row);
      this.add(color.binding, metallic.binding, roughness.binding, emissive.binding, emissiveStrength.binding, unlit.binding, doubleSided.binding, blend.binding);
      // The base color's alpha only matters to blended materials (and alpha-tested ones, which keep their texture's).
      if (mat.blend !== 'opaque') {
        const opacity = sliderRow('Opacity', () => mat.baseColor[3], this.undoable(mat, MATERIAL_FIELDS, 'material opacity', (v) => (mat.baseColor = [mat.baseColor[0], mat.baseColor[1], mat.baseColor[2], v])), 0, 1, 0.01);
        s.body.append(opacity.row);
        this.add(opacity.binding);
      }
      out.push(s.root);
    }

    // --- Light
    const light = obj.light;
    if (light) {
      const s = section('Light');
      const type = selectRow('Type', ['directional', 'point', 'spot'], () => light.type, this.undoable(light, LIGHT_FIELDS, 'light type', (v) => {
        light.type = v as LightType;
        this.refresh();
      }));
      const color = colorRow('Color', () => linearToHex(light.color), this.undoable(light, LIGHT_FIELDS, 'light color', (hex) => (light.color = hexToLinear(hex))));
      const intensity = numberRow('Intensity', () => light.intensity, this.undoable(light, LIGHT_FIELDS, 'light intensity', (v) => (light.intensity = v)), { step: light.type === 'directional' ? 0.1 : 1, min: 0, max: 10000 });
      s.body.append(type.row, color.row, intensity.row);
      this.add(type.binding, color.binding, intensity.binding);
      if (light.type !== 'directional') {
        const range = numberRow('Range', () => light.range, this.undoable(light, LIGHT_FIELDS, 'light range', (v) => (light.range = v)), { step: 0.5, min: 0.1, max: 1000 });
        s.body.append(range.row);
        this.add(range.binding);
      }
      if (light.type === 'spot') {
        const inner = sliderRow('Inner angle', () => light.innerAngle, this.undoable(light, LIGHT_FIELDS, 'light inner angle', (v) => (light.innerAngle = Math.min(v, light.outerAngle))), 0, 89, 0.5);
        const outer = sliderRow('Outer angle', () => light.outerAngle, this.undoable(light, LIGHT_FIELDS, 'light outer angle', (v) => (light.outerAngle = Math.max(v, light.innerAngle))), 1, 89, 0.5);
        s.body.append(inner.row, outer.row);
        this.add(inner.binding, outer.binding);
      }
      const shadows = checkboxRow('Cast shadows', () => light.castShadows, this.undoable(light, LIGHT_FIELDS, 'light cast shadows', (v) => (light.castShadows = v)));
      s.body.append(shadows.row);
      this.add(shadows.binding);
      const hint = {
        directional: 'Only the first shadow-casting directional light renders shadows. Rotate the object to aim it.',
        spot: 'Spot lights shine along the object’s local −Z axis. Up to twelve spot lights (or two point lights) cast ' +
          'shadows at once, the nearest first; a mesh around the light, like a lamp shade, blocks it unless it casts no shadows.',
        point: 'Up to two point lights (or twelve spot lights) cast shadows at once, the nearest first; a mesh around ' +
          'the light, like a lantern, blocks it unless it casts no shadows.',
      }[light.type];
      s.body.append(el('p', { class: 'hint', text: hint }));
      out.push(s.root);
    }

    if (obj.camera) out.push(this.buildCamera(obj));
    const shape = obj.getComponent(Shape2D);
    if (shape) out.push(this.buildShape2D(shape));
    const image = obj.getComponent(Image2D);
    if (image) out.push(this.buildImage2D(obj, image));
    const text = obj.getComponent(Text2D);
    if (text) out.push(this.buildText2D(text));
    const btn = obj.getComponent(Button);
    if (btn) out.push(this.buildButton(obj, btn));
    const toggle = obj.getComponent(Toggle);
    if (toggle) out.push(this.buildToggle(obj, toggle));
    const slider = obj.getComponent(Slider);
    if (slider) out.push(this.buildSlider(obj, slider));
    const progress = obj.getComponent(ProgressBar);
    if (progress) out.push(this.buildProgress(obj, progress));
    const field = obj.getComponent(TextField);
    if (field) out.push(this.buildTextField(obj, field));
    const dropdown = obj.getComponent(Dropdown);
    if (dropdown) out.push(this.buildDropdown(obj, dropdown));
    const stick = obj.getComponent(VirtualStick);
    if (stick) out.push(this.buildStick(stick));
    const layout = obj.getComponent(Layout2D);
    if (layout) out.push(this.buildLayout(layout));
    const mask = obj.getComponent(Mask2D);
    if (mask) out.push(this.buildMask(mask));
    const streamer = obj.getComponent(SceneStreamer);
    if (streamer) out.push(this.buildStreamer(obj, streamer));
    const source = obj.getComponent(AudioSource);
    if (source) out.push(this.buildAudioSource(obj, source));
    const animator = obj.getComponent(Animator);
    if (animator) out.push(this.buildAnimator(obj, animator));

    out.push(this.buildRigidBody(obj));
    const joint = obj.getComponent(Joint);
    if (joint) out.push(this.buildJoint(obj, joint));
    const character = obj.getComponent(CharacterController);
    if (character) out.push(this.buildCharacter(obj, character));
    const water = obj.getComponent(WaterVolume);
    const foliage = obj.getComponent(Foliage);
    const terrain = obj.getComponent(Terrain);
    if (water) out.push(this.buildWater(obj, water));
    const lodGroup = obj.getComponent(LODGroup);
    if (lodGroup) out.push(this.buildLODGroup(obj, lodGroup));
    if (foliage) out.push(this.buildFoliage(obj, foliage));
    if (terrain) out.push(this.buildTerrain(obj, terrain));
    const particles = obj.getComponent(ParticleSystem);
    if (particles) out.push(this.buildParticles(obj, particles));
    const surface = obj.getComponent(NavMeshSurface);
    if (surface) out.push(this.buildNavSurface(obj, surface));
    const agent = obj.getComponent(NavMeshAgent);
    if (agent) out.push(this.buildNavAgent(obj, agent));
    const obstacle = obj.getComponent(NavMeshObstacle);
    if (obstacle) out.push(this.buildNavObstacle(obj, obstacle));

    // --- Behaviours
    // Scripts that compiled to a module (no default export) have nothing to attach.
    const scripts = ed.scene.scripts.scripts.filter((sc) => sc.ctor || !sc.exports);
    const addSelect = el('select', { class: 'add-behaviour', 'aria-label': 'Add behaviour' }, [
      el('option', { value: '', text: '+ Add…' }),
      source && joint && character && water && lodGroup && foliage && particles && streamer && surface && agent && obstacle
        ? null
        : el('optgroup', { label: 'Components' }, [
            source ? null : el('option', { value: 'audio-source', text: 'Audio Source' }),
            joint ? null : el('option', { value: 'joint', text: 'Joint' }),
            character ? null : el('option', { value: 'character', text: 'Character Controller' }),
            water ? null : el('option', { value: 'water', text: 'Water Volume' }),
            lodGroup ? null : el('option', { value: 'lod-group', text: 'LOD Group' }),
            foliage ? null : el('option', { value: 'foliage', text: 'Foliage' }),
            particles ? null : el('option', { value: 'particles', text: 'Particle System' }),
            streamer ? null : el('option', { value: 'streamer', text: 'Scene Streamer' }),
            surface ? null : el('option', { value: 'nav-surface', text: 'NavMesh Surface' }),
            agent ? null : el('option', { value: 'nav-agent', text: 'NavMesh Agent' }),
            obstacle ? null : el('option', { value: 'nav-obstacle', text: 'NavMesh Obstacle' }),
          ]),
      el('optgroup', { label: 'Built-in' }, Object.keys(BEHAVIOURS).map((k) => el('option', { value: `builtin:${k}`, text: k }))),
      el('optgroup', { label: 'Scripts' }, [
        ...scripts.map((sc) => el('option', { value: `script:${sc.id}`, text: `${sc.name}.ts` })),
        el('option', { value: 'new-script', text: '＋ New script…' }),
      ]),
    ]);
    addSelect.addEventListener('change', () => {
      const v = addSelect.value;
      addSelect.value = '';
      if (v === 'audio-source') ed.setAudioSource(obj, true);
      else if (v === 'joint') ed.setJoint(obj, true);
      else if (v === 'character') ed.setCharacterController(obj, true);
      else if (v === 'water') ed.setWaterVolume(obj, true);
      else if (v === 'lod-group') ed.setLODGroup(obj, true);
      else if (v === 'foliage') ed.setFoliage(obj, true);
      else if (v === 'particles') ed.setParticleSystem(obj, true);
      else if (v === 'streamer') ed.setSceneStreamer(obj, true);
      else if (v === 'nav-surface' || v === 'nav-agent' || v === 'nav-obstacle') ed.setNavComponent(obj, v.slice(4) as 'surface' | 'agent' | 'obstacle', true);
      else if (v.startsWith('builtin:')) ed.addBehaviour(obj, createBehaviour(v.slice(8)));
      else if (v.startsWith('script:')) {
        const asset = scripts.find((sc) => `script:${sc.id}` === v);
        if (asset) ed.addBehaviour(obj, asset.create());
      } else if (v === 'new-script') {
        const asset = ed.createScript(`${obj.name} Script`);
        ed.addBehaviour(obj, asset.create());
        ed.setView('scripts', asset);
      }
    });
    const beh = section('Behaviours', addSelect);
    if (obj.behaviours.length === 0) beh.body.append(el('p', { class: 'hint', text: 'No behaviours. Behaviours run in Play mode; scripts are written in the Scripts tab.' }));
    for (const b of obj.behaviours) {
      const enabled = el('input', { type: 'checkbox', title: 'Enabled' });
      enabled.checked = b.enabled;
      enabled.addEventListener('change', () => (b.enabled = enabled.checked));
      const asset = b instanceof Script ? b.asset : null;
      const header = el('div', { class: 'behaviour-header' }, [
        enabled,
        el('span', { class: asset ? 'behaviour-script' : undefined, text: asset ? `${b.typeName}.ts` : b.typeName }),
        asset ? button('Edit', () => ed.setView('scripts', asset), 'btn btn-small edit-script') : null,
        button('✕', () => ed.removeBehaviour(obj, b), 'btn btn-small'),
      ]);
      const box = el('div', { class: 'behaviour' }, [header]);
      for (const key of Object.keys(b.params)) {
        const r = numberRow(key, () => b.params[key], this.undoable(b.params, [key], `parameter ${String(key).toLowerCase()}`, (v) => (b.params[key] = v)), { step: 0.1 });
        box.append(r.row);
        this.add(r.binding);
      }
      if (b instanceof Script && asset) {
        const status = el('p', { class: 'hint behaviour-status' });
        this.add({
          sync: () => {
            const a = asset;
            const compile = a.compileError;
            let text = '', cls = 'hint behaviour-status';
            if (b.error) {
              text = `Paused: ${b.error.message}${b.error.line ? ` (line ${b.error.line})` : ''}`;
              cls += ' status-error';
            } else if (compile && !a.ctor) {
              text = `Doesn’t compile: ${compile.message}`;
              cls += ' status-error';
            } else if (compile) {
              text = 'Has compile errors; running the last version that compiled.';
              cls += ' status-warning';
            } else if (Object.keys(b.params).length === 0) text = 'No public number fields.';
            if (status.textContent !== text) status.textContent = text;
            if (status.className !== cls) status.className = cls;
            status.hidden = !text;
          },
        });
        box.append(status);
      }
      beh.body.append(box);
    }
    out.push(beh.root);
    return out;
  }

  /** For objects of a prefab instance: which prefab, how much the instance changes, and Apply / Revert / Unpack. */
  private buildPrefab(obj: GameObject): HTMLElement | null {
    const ed = this.editor;
    const root = ed.prefabRootOf(obj);
    if (!root) return null;
    const sec = section('Prefab');
    sec.root.classList.add('prefab-section');
    const outermost = ed.isOutermostInstance(root);
    if (root !== obj) sec.body.append(row('Part of', button(root.name, () => ed.select(root), 'btn btn-small prefab-root-link')));
    const asset = ed.prefabAsset(root);
    if (!asset) {
      sec.body.append(el('p', { class: 'hint', text: `${root.name}'s prefab is missing, so it's an empty stand-in. Saving keeps the instance as it was.` }));
      if (outermost) sec.body.append(row('', button('Unpack', () => ed.unpackPrefab(root), 'btn btn-small')));
      return sec.root;
    }
    const info = el('p', { class: 'hint prefab-info' });
    // Counting changes serializes the instance, so only every half second.
    let next = 0;
    const update = () => {
      if (performance.now() < next) return;
      next = performance.now() + 500;
      const n = outermost ? ed.instanceChanges(root) : -1;
      info.textContent = `Instance of ${asset.path ?? asset.name}${n < 0 ? '' : n ? ` with ${n} change${n === 1 ? '' : 's'}` : ', unchanged'}.`;
    };
    update();
    this.add({ sync: update });
    const apply = button('Apply', () => void ed.applyPrefab(root), 'btn btn-small apply-prefab');
    apply.title = `Write this instance's changes into ${asset.name}; every instance gets them`;
    const buttons = [apply];
    if (outermost) {
      const revert = button('Revert', () => ed.revertPrefab(root), 'btn btn-small revert-prefab');
      revert.title = `Throw away this instance's changes`;
      const unpack = button('Unpack', () => ed.unpackPrefab(root), 'btn btn-small unpack-prefab');
      unpack.title = 'Turn the instance into plain objects';
      buttons.push(revert, unpack);
    }
    sec.body.append(info, row('', ...buttons));
    return sec.root;
  }

  private buildCamera(obj: GameObject): HTMLElement {
    const ed = this.editor;
    const cam = obj.camera!;
    const s = section('Camera', button('Align to view', () => ed.alignToView(obj), 'btn btn-small align-camera'));
    const projection = selectRow('Projection', [...PROJECTIONS], () => cam.projection, this.undoable(cam, CAMERA_FIELDS, 'camera projection', (v) => {
      cam.projection = v as Projection;
      this.refresh();
    }));
    s.body.append(projection.row);
    this.add(projection.binding);
    if (cam.projection === 'perspective') {
      const fov = sliderRow('Field of view', () => cam.fovDeg, this.undoable(cam, CAMERA_FIELDS, 'camera field of view', (v) => (cam.fovDeg = v)), 5, 150, 0.5);
      s.body.append(fov.row);
      this.add(fov.binding);
    } else {
      const size = numberRow('Size', () => cam.orthoSize, this.undoable(cam, CAMERA_FIELDS, 'camera size', (v) => (cam.orthoSize = v)), { step: 0.1, min: 0.01, max: 10000 });
      s.body.append(size.row);
      this.add(size.binding);
    }
    const near = numberRow('Near', () => cam.near, this.undoable(cam, CAMERA_FIELDS, 'camera near', (v) => (cam.near = Math.min(v, cam.far * 0.999))), { step: 0.01, min: 0.001, max: 10000, precision: 3 });
    const far = numberRow('Far', () => cam.far, this.undoable(cam, CAMERA_FIELDS, 'camera far', (v) => (cam.far = Math.max(v, cam.near * 1.001))), { step: 1, min: 0.01, max: 100000 });
    const priority = numberRow('Priority', () => cam.priority, this.undoable(cam, CAMERA_FIELDS, 'camera priority', (v) => (cam.priority = Math.round(v))), { step: 1, min: -1000, max: 1000, precision: 0 });
    s.body.append(near.row, far.row, priority.row);
    this.add(near.binding, far.binding, priority.binding);
    const state = el('p', { class: 'hint camera-status' });
    this.add({
      sync: () => {
        const active = ed.scene.activeCamera();
        const text =
          active === obj
            ? 'Active camera: Play renders through it. Press C (or 🎥 Camera) to look through it now.'
            : active
              ? `Inactive: ${active.name} is the active camera. The visible camera with the highest priority is used.`
              : 'Inactive: the object is hidden.';
        if (state.textContent !== text) state.textContent = text;
      },
    });
    s.body.append(state, el('p', { class: 'hint', text: 'Cameras look along the object’s local −Z axis, with local +Y up.' }));
    return s.root;
  }

  /** Space, anchor, layer and order rows shared by the 2D renderers (a mask, which draws nothing, has no layer or order). */
  private placement2D(r: Renderer2D, body: HTMLElement): void {
    const fields: (keyof Renderer2D & string)[] = ['space', 'anchor', 'layer', 'order'];
    const space = selectRow('Space', [...SPACES_2D], () => r.space, this.undoable(r, fields, '2D space', (v) => {
      r.space = v as Space2D;
      this.refresh();
    }));
    // The project's layers (☰ → 2D Layers…); a name that isn't one stays listed, so it's visible.
    const layerNames = [...new Set([...this.editor.project.project.layers2D, r.layer])];
    const layer = selectRow('Layer', layerNames, () => r.layer, this.undoable(r, fields, '2D layer', (v) => (r.layer = v)), (n) =>
      layerNames.indexOf(n) >= this.editor.project.project.layers2D.length ? `${n} (not a layer: drawn as Default)` : n,
    );
    layer.row.title = 'Higher layers draw on top (☰ → 2D Layers… sets them up)';
    const order = numberRow('Order', () => r.order, this.undoable(r, fields, '2D order', (v) => (r.order = Math.round(v))), { step: 1, min: -1000, max: 1000, precision: 0 });
    order.row.title = 'Within its layer, higher draws on top';
    body.append(space.row);
    this.add(space.binding);
    if (r.space === 'screen') {
      const anchor = selectRow('Anchor', [...ANCHORS_2D], () => r.anchor, this.undoable(r, fields, '2D anchor', (v) => (r.anchor = v as Anchor2D)));
      body.append(anchor.row);
      this.add(anchor.binding);
    }
    if (r instanceof Mask2D) return;
    body.append(layer.row, order.row);
    this.add(layer.binding, order.binding);
  }

  private hint2D(r: Renderer2D): HTMLElement {
    return el('p', {
      class: 'hint',
      text: r.space === 'screen'
        ? 'Screen space: sizes and position are pixels from the anchor (+Y up). Drag it in the viewport to move it.'
        : 'World space: drawn on the object’s local XY plane, facing +Z. Colors are display colors, unaffected by lighting.',
    });
  }

  private buildShape2D(sh: Shape2D): HTMLElement {
    const s = section('Shape 2D');
    const kind = selectRow('Shape', [...SHAPE_KINDS_2D], () => sh.shape, this.undoable(sh, SHAPE2D_FIELDS, 'shape shape', (v) => {
      sh.shape = v as ShapeKind2D;
      this.refresh();
    }));
    s.body.append(kind.row);
    this.add(kind.binding);
    this.placement2D(sh, s.body);
    const unit = sh.space === 'screen' ? 1 : 0.05;
    if (sh.shape !== 'path') {
      const width = numberRow('Width', () => sh.width, this.undoable(sh, SHAPE2D_FIELDS, 'shape width', (v) => (sh.width = v)), { step: unit, min: 0 });
      const height = numberRow('Height', () => sh.height, this.undoable(sh, SHAPE2D_FIELDS, 'shape height', (v) => (sh.height = v)), { step: unit, min: 0 });
      s.body.append(width.row, height.row);
      this.add(width.binding, height.binding);
    }
    if (sh.shape === 'rectangle') {
      const radius = numberRow('Corner radius', () => sh.cornerRadius, this.undoable(sh, SHAPE2D_FIELDS, 'shape corner radius', (v) => (sh.cornerRadius = v)), { step: unit, min: 0 });
      s.body.append(radius.row);
      this.add(radius.binding);
    } else if (sh.shape === 'polygon') {
      const sides = numberRow('Sides', () => sh.sides, this.undoable(sh, SHAPE2D_FIELDS, 'shape sides', (v) => (sh.sides = Math.max(3, Math.round(v)))), { step: 1, min: 3, max: 64, precision: 0 });
      s.body.append(sides.row);
      this.add(sides.binding);
    } else if (sh.shape === 'path') {
      const closed = checkboxRow('Closed', () => sh.closed, this.undoable(sh, SHAPE2D_FIELDS, 'shape closed', (v) => (sh.closed = v)));
      s.body.append(closed.row, el('p', { class: 'hint', text: `${sh.points.length >> 1} points. Set \`points\` (flat x, y list) from a script.` }));
      this.add(closed.binding);
    }
    const filled = checkboxRow('Filled', () => sh.filled, this.undoable(sh, SHAPE2D_FIELDS, 'shape filled', (v) => (sh.filled = v)));
    const fill = rgbaRow('Fill color', () => sh.fillColor, this.undoable(sh, SHAPE2D_FIELDS, 'shape fill color', (c) => (sh.fillColor = c)));
    const strokeWidth = numberRow('Outline width', () => sh.strokeWidth, this.undoable(sh, SHAPE2D_FIELDS, 'shape outline width', (v) => (sh.strokeWidth = v)), { step: unit / 5, min: 0 });
    const stroke = rgbaRow('Outline color', () => sh.strokeColor, this.undoable(sh, SHAPE2D_FIELDS, 'shape outline color', (c) => (sh.strokeColor = c)));
    s.body.append(filled.row, fill.row, strokeWidth.row, stroke.row, this.hint2D(sh));
    this.add(filled.binding, fill.bindings, strokeWidth.binding, stroke.bindings);
    return s.root;
  }

  /**
   * An image field's row: its name, ▾ (the project's images), Load… (a new image file) and ✕. `tint` is the color
   * field that multiplies it (white once it gets its first image).
   */
  private imageRow(obj: GameObject, holder: object, key: string, label: string, tint?: string): HTMLElement {
    const ed = this.editor;
    const current = (holder as Record<string, Texture | null>)[key] ?? null;
    const set = (t: Texture | null) => ed.setImageField(obj, holder, key, t, tint);
    const input = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,.hdr,.ktx2', hidden: true });
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      input.value = '';
      const texture = await ed.importImage(file);
      if (texture) set(texture);
    });
    const pick = button('▾', () => {
      const images = ed.project.project.assets.filter((a) => kindOf(a) === 'image');
      const entries: MenuEntry[] = images.length
        ? images.map((a) => ({ label: a.path ?? a.name, checked: () => usesAsset(current, a.id), action: () => set(ed.project.texture(a.id)) }))
        : [{ label: 'No images in the project yet: Load… one', enabled: () => false, action: () => {} }];
      const r = pick.getBoundingClientRect();
      ContextMenu.open(entries, r.left, r.bottom);
    }, 'btn btn-small');
    pick.title = "One of the project's images";
    const r = row(
      label,
      el('span', { class: 'tex-name', text: current?.name ?? 'none' }),
      pick,
      button('Load…', () => input.click(), 'btn btn-small'),
      button('✕', () => set(null), 'btn btn-small'),
      input,
    );
    return r;
  }

  /** A row of four numbers (left, bottom, right, top) for nine-slice borders, in image pixels. */
  private borderRow(holder: object, key: string, fields: readonly string[], label: string): HTMLElement {
    const h = holder as Record<string, number[]>;
    const set = this.undoable(holder, fields, `${label.toLowerCase()}`, (i: number, v: number) => {
      const b = [...h[key]];
      b[i] = Math.max(0, v);
      h[key] = b;
    });
    const inputs = (['L', 'B', 'R', 'T'] as const).map((side, i) => {
      const n = numberInput(() => h[key][i], (v) => set(i, v), { step: 1, min: 0, precision: 1 });
      const tag = el('span', { class: 'axis-tag range-tag', text: side });
      n.scrub(tag);
      this.add(n.binding);
      return el('div', { class: 'vec-field' }, [tag, n.input]);
    });
    const r = row(label, ...inputs);
    r.title = 'Nine-slice borders in image pixels (left, bottom, right, top): the corners keep their size, the edges and middle stretch. All 0: the image stretches whole';
    return r;
  }

  private buildImage2D(obj: GameObject, im: Image2D): HTMLElement {
    const s = section('Image 2D');
    s.body.append(this.imageRow(obj, im, 'texture', 'Image'));
    this.placement2D(im, s.body);
    const unit = im.space === 'screen' ? 1 : 0.05;
    const width = numberRow('Width', () => im.width, this.undoable(im, IMAGE2D_FIELDS, 'image width', (v) => (im.width = v)), { step: unit, min: 0 });
    const height = numberRow('Height', () => im.height, this.undoable(im, IMAGE2D_FIELDS, 'image height', (v) => (im.height = v)), { step: unit, min: 0 });
    const aspect = checkboxRow('Keep aspect', () => im.preserveAspect, this.undoable(im, IMAGE2D_FIELDS, 'image keep aspect', (v) => (im.preserveAspect = v)));
    aspect.row.title = 'Fits the image inside the width and height at its own aspect ratio instead of stretching it';
    const color = rgbaRow('Color', () => im.color, this.undoable(im, IMAGE2D_FIELDS, 'image color', (c) => (im.color = c)));
    // x, y, width, height of the part shown, as fractions of the image.
    const setRegion = this.undoable(im, IMAGE2D_FIELDS, 'image region', (i: number, v: number) => {
      const r = [...im.region] as Vec4;
      r[i] = v;
      im.region = r;
    });
    const regionInputs = (['X', 'Y', 'W', 'H'] as const).map((axis, i) => {
      const n = numberInput(() => im.region[i], (v) => setRegion(i, v), { step: 0.01, min: 0, max: 1 });
      const tag = el('span', { class: 'axis-tag range-tag', text: axis });
      n.scrub(tag);
      this.add(n.binding);
      return el('div', { class: 'vec-field' }, [tag, n.input]);
    });
    const region = row('Region', ...regionInputs);
    region.title = 'The part of the image shown (a sprite sheet frame): x, y, width and height as fractions of the image, from its top-left corner';
    const border = this.borderRow(im, 'border', IMAGE2D_FIELDS, 'Border');
    const borderScale = numberRow('Border scale', () => im.borderScale, this.undoable(im, IMAGE2D_FIELDS, 'image border scale', (v) => (im.borderScale = v)), { step: 0.01, min: 0 });
    borderScale.row.title = 'Local units per image pixel of the border (1 in screen space; about 0.01 in world space)';
    const flipX = checkboxRow('Flip X', () => im.flipX, this.undoable(im, IMAGE2D_FIELDS, 'image flip x', (v) => (im.flipX = v)));
    const flipY = checkboxRow('Flip Y', () => im.flipY, this.undoable(im, IMAGE2D_FIELDS, 'image flip y', (v) => (im.flipY = v)));
    const fill = sliderRow('Fill', () => im.fill, this.undoable(im, IMAGE2D_FIELDS, 'image fill', (v) => (im.fill = v)), 0, 1, 0.01);
    fill.row.title = 'How much of it shows, from the fill origin: a health or loading bar';
    const origin = selectRow('Fill from', [...FILL_ORIGINS], () => im.fillOrigin, this.undoable(im, IMAGE2D_FIELDS, 'image fill from', (v) => (im.fillOrigin = v as FillOrigin)));
    s.body.append(width.row, height.row, aspect.row, color.row, region, border, borderScale.row, flipX.row, flipY.row, fill.row, origin.row, this.hint2D(im));
    this.add(width.binding, height.binding, aspect.binding, color.bindings, borderScale.binding, flipX.binding, flipY.binding, fill.binding, origin.binding);
    return s.root;
  }

  private buildText2D(t: Text2D): HTMLElement {
    const s = section('Text 2D');
    const text = textAreaRow('Text', () => t.text, this.undoable(t, TEXT2D_FIELDS, 'text text', (v) => (t.text = v)));
    s.body.append(text.row);
    this.add(text.binding);
    this.placement2D(t, s.body);
    const unit = t.space === 'screen' ? 1 : 0.05;
    const size = numberRow('Font size', () => t.fontSize, this.undoable(t, TEXT2D_FIELDS, 'text font size', (v) => (t.fontSize = v)), { step: unit, min: 0 });
    const font = textRow('Font', () => t.fontFamily, this.undoable(t, TEXT2D_FIELDS, 'text font', (v) => (t.fontFamily = v.trim() || 'sans-serif')));
    const bold = checkboxRow('Bold', () => t.bold, this.undoable(t, TEXT2D_FIELDS, 'text bold', (v) => (t.bold = v)));
    const color = rgbaRow('Color', () => t.color, this.undoable(t, TEXT2D_FIELDS, 'text color', (c) => (t.color = c)));
    const align = selectRow('Align', [...TEXT_ALIGNS], () => t.align, this.undoable(t, TEXT2D_FIELDS, 'text align', (v) => (t.align = v as TextAlign)));
    const vAlign = selectRow('Vertical align', [...TEXT_BASELINES], () => t.verticalAlign, this.undoable(t, TEXT2D_FIELDS, 'text vertical align', (v) => (t.verticalAlign = v as TextBaseline)));
    const lineHeight = numberRow('Line height', () => t.lineHeight, this.undoable(t, TEXT2D_FIELDS, 'text line height', (v) => (t.lineHeight = v)), { step: 0.05, min: 0.1, max: 10 });
    const maxWidth = numberRow('Wrap width', () => t.maxWidth, this.undoable(t, TEXT2D_FIELDS, 'text wrap width', (v) => (t.maxWidth = v)), { step: unit * 10, min: 0 });
    const outline = numberRow('Outline width', () => t.outlineWidth, this.undoable(t, TEXT2D_FIELDS, 'text outline width', (v) => (t.outlineWidth = v)), { step: unit / 5, min: 0 });
    const outlineColor = rgbaRow('Outline color', () => t.outlineColor, this.undoable(t, TEXT2D_FIELDS, 'text outline color', (c) => (t.outlineColor = c)));
    s.body.append(size.row, font.row, bold.row, color.row, align.row, vAlign.row, lineHeight.row, maxWidth.row, outline.row, outlineColor.row, this.hint2D(t));
    this.add(size.binding, font.binding, bold.binding, color.bindings, align.binding, vAlign.binding, lineHeight.binding, maxWidth.binding, outline.binding, outlineColor.bindings);
    return s.root;
  }

  /** Rows every UI widget has: placement, and whether it takes input. */
  private widgetRows(w: Widget2D, body: HTMLElement): void {
    this.placement2D(w, body);
    const on = checkboxRow('Interactable', () => w.interactable, this.undoable(w, ['interactable'], 'widget interactable', (v) => (w.interactable = v)));
    body.append(on.row);
    this.add(on.binding);
  }

  private buildButton(obj: GameObject, b: Button): HTMLElement {
    const s = section('Button');
    this.widgetRows(b, s.body);
    const text = textRow('Text', () => b.text, this.undoable(b, BUTTON_FIELDS, 'button text', (v) => (b.text = v)));
    const size = numberRow('Font size', () => b.fontSize, this.undoable(b, BUTTON_FIELDS, 'button font size', (v) => (b.fontSize = v)), { step: 1, min: 1 });
    const bold = checkboxRow('Bold', () => b.bold, this.undoable(b, BUTTON_FIELDS, 'button bold', (v) => (b.bold = v)));
    const width = numberRow('Width', () => b.width, this.undoable(b, BUTTON_FIELDS, 'button width', (v) => (b.width = v)), { step: 1, min: 0 });
    const height = numberRow('Height', () => b.height, this.undoable(b, BUTTON_FIELDS, 'button height', (v) => (b.height = v)), { step: 1, min: 0 });
    const radius = numberRow('Corner radius', () => b.cornerRadius, this.undoable(b, BUTTON_FIELDS, 'button corner radius', (v) => (b.cornerRadius = v)), { step: 1, min: 0 });
    const color = rgbaRow('Color', () => b.color, this.undoable(b, BUTTON_FIELDS, 'button color', (c) => (b.color = c)));
    const textColor = rgbaRow('Text color', () => b.textColor, this.undoable(b, BUTTON_FIELDS, 'button text color', (c) => (b.textColor = c)));
    const action = textRow('Action', () => b.action, this.undoable(b, BUTTON_FIELDS, 'button action', (v) => (b.action = v.trim())));
    action.row.title = 'An input action the button holds while pressed, for on-screen controls (☰ → Input… lists them)';
    s.body.append(text.row, size.row, bold.row, width.row, height.row, radius.row, color.row, textColor.row, action.row);
    s.body.append(this.imageRow(obj, b, 'image', 'Image', 'color'), this.borderRow(b, 'imageBorder', BUTTON_FIELDS, 'Image border'));
    this.add(text.binding, size.binding, bold.binding, width.binding, height.binding, radius.binding, color.bindings, textColor.bindings, action.binding);
    s.body.append(el('p', { class: 'hint', text: 'In Play, scripts hear clicks: button.clicked.connect(() => …). Arrows, the D-pad and Tab move the focus; Enter or A presses.' }));
    return s.root;
  }

  private buildToggle(obj: GameObject, t: Toggle): HTMLElement {
    const s = section('Toggle');
    this.widgetRows(t, s.body);
    const text = textRow('Text', () => t.text, this.undoable(t, TOGGLE_FIELDS, 'toggle text', (v) => (t.text = v)));
    const checked = checkboxRow('Checked', () => t.checked, this.undoable(t, TOGGLE_FIELDS, 'toggle checked', (v) => (t.checked = v)));
    const size = numberRow('Font size', () => t.fontSize, this.undoable(t, TOGGLE_FIELDS, 'toggle font size', (v) => (t.fontSize = v)), { step: 1, min: 1 });
    const width = numberRow('Width', () => t.width, this.undoable(t, TOGGLE_FIELDS, 'toggle width', (v) => (t.width = v)), { step: 1, min: 0 });
    const height = numberRow('Height', () => t.height, this.undoable(t, TOGGLE_FIELDS, 'toggle height', (v) => (t.height = v)), { step: 1, min: 0 });
    const color = rgbaRow('Color', () => t.color, this.undoable(t, TOGGLE_FIELDS, 'toggle color', (c) => (t.color = c)));
    const textColor = rgbaRow('Text color', () => t.textColor, this.undoable(t, TOGGLE_FIELDS, 'toggle text color', (c) => (t.textColor = c)));
    const check = rgbaRow('Check color', () => t.checkColor, this.undoable(t, TOGGLE_FIELDS, 'toggle check color', (c) => (t.checkColor = c)));
    s.body.append(text.row, checked.row, size.row, width.row, height.row, color.row, textColor.row, check.row);
    s.body.append(
      this.imageRow(obj, t, 'image', 'Box image', 'color'),
      this.imageRow(obj, t, 'checkImage', 'Check image', 'checkColor'),
      this.borderRow(t, 'imageBorder', TOGGLE_FIELDS, 'Image border'),
    );
    this.add(text.binding, checked.binding, size.binding, width.binding, height.binding, color.bindings, textColor.bindings, check.bindings);
    return s.root;
  }

  private buildSlider(obj: GameObject, sl: Slider): HTMLElement {
    const s = section('Slider');
    this.widgetRows(sl, s.body);
    const value = numberRow('Value', () => sl.value, this.undoable(sl, SLIDER_FIELDS, 'slider value', (v) => (sl.value = v)), { step: 0.01 });
    const min = numberRow('Min', () => sl.min, this.undoable(sl, SLIDER_FIELDS, 'slider min', (v) => (sl.min = v)), { step: 0.1 });
    const max = numberRow('Max', () => sl.max, this.undoable(sl, SLIDER_FIELDS, 'slider max', (v) => (sl.max = v)), { step: 0.1 });
    const step = numberRow('Step', () => sl.step, this.undoable(sl, SLIDER_FIELDS, 'slider step', (v) => (sl.step = v)), { step: 0.01, min: 0 });
    const width = numberRow('Width', () => sl.width, this.undoable(sl, SLIDER_FIELDS, 'slider width', (v) => (sl.width = v)), { step: 1, min: 0 });
    const height = numberRow('Height', () => sl.height, this.undoable(sl, SLIDER_FIELDS, 'slider height', (v) => (sl.height = v)), { step: 1, min: 0 });
    const color = rgbaRow('Color', () => sl.color, this.undoable(sl, SLIDER_FIELDS, 'slider color', (c) => (sl.color = c)));
    const fill = rgbaRow('Fill color', () => sl.fillColor, this.undoable(sl, SLIDER_FIELDS, 'slider fill color', (c) => (sl.fillColor = c)));
    const handle = rgbaRow('Handle color', () => sl.handleColor, this.undoable(sl, SLIDER_FIELDS, 'slider handle color', (c) => (sl.handleColor = c)));
    s.body.append(value.row, min.row, max.row, step.row, width.row, height.row, color.row, fill.row, handle.row);
    s.body.append(
      this.imageRow(obj, sl, 'image', 'Track image', 'color'),
      this.imageRow(obj, sl, 'fillImage', 'Fill image', 'fillColor'),
      this.imageRow(obj, sl, 'handleImage', 'Handle image', 'handleColor'),
      this.borderRow(sl, 'imageBorder', SLIDER_FIELDS, 'Image border'),
    );
    this.add(value.binding, min.binding, max.binding, step.binding, width.binding, height.binding, color.bindings, fill.bindings, handle.bindings);
    s.body.append(el('p', { class: 'hint', text: 'Not interactable, it shows a value without a handle (a Progress Bar does that with more options).' }));
    return s.root;
  }

  private buildProgress(obj: GameObject, p: ProgressBar): HTMLElement {
    const s = section('Progress Bar');
    this.placement2D(p, s.body);
    const set = <T,>(label: string, f: (v: T) => void) => this.undoable(p, PROGRESS_FIELDS, `progress bar ${label}`, f);
    const value = numberRow('Value', () => p.value, set('value', (v: number) => (p.value = v)), { step: 0.01 });
    const min = numberRow('Min', () => p.min, set('min', (v: number) => (p.min = v)), { step: 0.1 });
    const max = numberRow('Max', () => p.max, set('max', (v: number) => (p.max = v)), { step: 0.1 });
    const origin = selectRow('Fill from', [...FILL_ORIGINS], () => p.fillOrigin, set('fill from', (v: string) => (p.fillOrigin = v as FillOrigin)));
    const width = numberRow('Width', () => p.width, set('width', (v: number) => (p.width = v)), { step: 1, min: 0 });
    const height = numberRow('Height', () => p.height, set('height', (v: number) => (p.height = v)), { step: 1, min: 0 });
    const radius = numberRow('Corner radius', () => p.cornerRadius, set('corner radius', (v: number) => (p.cornerRadius = v)), { step: 1, min: 0 });
    const color = rgbaRow('Color', () => p.color, set('color', (c: Vec4) => (p.color = c)));
    const fill = rgbaRow('Fill color', () => p.fillColor, set('fill color', (c: Vec4) => (p.fillColor = c)));
    s.body.append(value.row, min.row, max.row, origin.row, width.row, height.row, radius.row, color.row, fill.row);
    s.body.append(
      this.imageRow(obj, p, 'image', 'Image', 'color'),
      this.imageRow(obj, p, 'fillImage', 'Fill image', 'fillColor'),
      this.borderRow(p, 'imageBorder', PROGRESS_FIELDS, 'Image border'),
      el('p', { class: 'hint', text: 'Set value from a script: bar.value = health. The fill is cut at the value, not squeezed.' }),
    );
    this.add(value.binding, min.binding, max.binding, origin.binding, width.binding, height.binding, radius.binding, color.bindings, fill.bindings);
    return s.root;
  }

  private buildTextField(obj: GameObject, t: TextField): HTMLElement {
    const s = section('Text Field');
    this.widgetRows(t, s.body);
    const set = <T,>(label: string, f: (v: T) => void) => this.undoable(t, TEXT_FIELD_FIELDS, `text field ${label}`, f);
    const text = textRow('Text', () => t.text, set('text', (v: string) => (t.text = v)));
    const placeholder = textRow('Placeholder', () => t.placeholder, set('placeholder', (v: string) => (t.placeholder = v)));
    const maxLength = numberRow('Max length', () => t.maxLength, set('max length', (v: number) => (t.maxLength = Math.max(0, Math.round(v)))), { step: 1, min: 0, precision: 0 });
    maxLength.row.title = 'The most characters it takes (0: any number)';
    const password = checkboxRow('Password', () => t.password, set('password', (v: boolean) => (t.password = v)));
    const size = numberRow('Font size', () => t.fontSize, set('font size', (v: number) => (t.fontSize = v)), { step: 1, min: 1 });
    const width = numberRow('Width', () => t.width, set('width', (v: number) => (t.width = v)), { step: 1, min: 0 });
    const height = numberRow('Height', () => t.height, set('height', (v: number) => (t.height = v)), { step: 1, min: 0 });
    const radius = numberRow('Corner radius', () => t.cornerRadius, set('corner radius', (v: number) => (t.cornerRadius = v)), { step: 1, min: 0 });
    const color = rgbaRow('Color', () => t.color, set('color', (c: Vec4) => (t.color = c)));
    const textColor = rgbaRow('Text color', () => t.textColor, set('text color', (c: Vec4) => (t.textColor = c)));
    const placeholderColor = rgbaRow('Placeholder color', () => t.placeholderColor, set('placeholder color', (c: Vec4) => (t.placeholderColor = c)));
    s.body.append(text.row, placeholder.row, maxLength.row, password.row, size.row, width.row, height.row, radius.row, color.row, textColor.row, placeholderColor.row);
    s.body.append(
      this.imageRow(obj, t, 'image', 'Image', 'color'),
      this.borderRow(t, 'imageBorder', TEXT_FIELD_FIELDS, 'Image border'),
      el('p', { class: 'hint', text: 'In Play, clicking it takes the keyboard: field.changed fires on each edit, field.submitted on Enter; Esc lets go.' }),
    );
    this.add(
      text.binding, placeholder.binding, maxLength.binding, password.binding, size.binding, width.binding, height.binding, radius.binding, color.bindings,
      textColor.bindings, placeholderColor.bindings,
    );
    return s.root;
  }

  private buildDropdown(obj: GameObject, d: Dropdown): HTMLElement {
    const s = section('Dropdown');
    this.widgetRows(d, s.body);
    const fields = [...DROPDOWN_FIELDS, 'options'];
    const set = <T,>(label: string, f: (v: T) => void) => this.undoable(d, fields, `dropdown ${label}`, f);
    const options = textAreaRow('Options', () => d.options.join('\n'), set('options', (v: string) => (d.options = v.split('\n').map((x) => x.trim()).filter(Boolean))));
    options.row.title = 'One option per line';
    const value = numberRow('Value', () => d.value, set('value', (v: number) => (d.value = Math.max(0, Math.round(v)))), { step: 1, min: 0, precision: 0 });
    value.row.title = 'The index of the option shown (0: the first)';
    const size = numberRow('Font size', () => d.fontSize, set('font size', (v: number) => (d.fontSize = v)), { step: 1, min: 1 });
    const width = numberRow('Width', () => d.width, set('width', (v: number) => (d.width = v)), { step: 1, min: 0 });
    const height = numberRow('Height', () => d.height, set('height', (v: number) => (d.height = v)), { step: 1, min: 0 });
    const radius = numberRow('Corner radius', () => d.cornerRadius, set('corner radius', (v: number) => (d.cornerRadius = v)), { step: 1, min: 0 });
    const color = rgbaRow('Color', () => d.color, set('color', (c: Vec4) => (d.color = c)));
    const textColor = rgbaRow('Text color', () => d.textColor, set('text color', (c: Vec4) => (d.textColor = c)));
    s.body.append(options.row, value.row, size.row, width.row, height.row, radius.row, color.row, textColor.row);
    s.body.append(
      this.imageRow(obj, d, 'image', 'Image', 'color'),
      this.borderRow(d, 'imageBorder', DROPDOWN_FIELDS, 'Image border'),
      el('p', { class: 'hint', text: 'In Play, picking an option fires dropdown.changed with its index and text.' }),
    );
    this.add(options.binding, value.binding, size.binding, width.binding, height.binding, radius.binding, color.bindings, textColor.bindings);
    return s.root;
  }

  private buildMask(m: Mask2D): HTMLElement {
    const s = section('Mask 2D');
    this.placement2D(m, s.body);
    const unit = m.space === 'screen' ? 1 : 0.05;
    const width = numberRow('Width', () => m.width, this.undoable(m, MASK2D_FIELDS, 'mask width', (v) => (m.width = v)), { step: unit, min: 0 });
    const height = numberRow('Height', () => m.height, this.undoable(m, MASK2D_FIELDS, 'mask height', (v) => (m.height = v)), { step: unit, min: 0 });
    s.body.append(
      width.row,
      height.row,
      el('p', { class: 'hint', text: 'Cuts the 2D of this object and everything under it (in the same space) to this rectangle. Move a child to scroll its content.' }),
    );
    this.add(width.binding, height.binding);
    return s.root;
  }

  private buildStick(st: VirtualStick): HTMLElement {
    const s = section('Virtual Stick');
    this.widgetRows(st, s.body);
    const radius = numberRow('Radius', () => st.radius, this.undoable(st, STICK_FIELDS, 'stick radius', (v) => (st.radius = v)), { step: 1, min: 0 });
    const action = textRow('Action', () => st.action, this.undoable(st, STICK_FIELDS, 'stick action', (v) => (st.action = v.trim())));
    const color = rgbaRow('Color', () => st.color, this.undoable(st, STICK_FIELDS, 'stick color', (c) => (st.color = c)));
    const knob = rgbaRow('Knob color', () => st.knobColor, this.undoable(st, STICK_FIELDS, 'stick knob color', (c) => (st.knobColor = c)));
    s.body.append(radius.row, action.row, color.row, knob.row);
    this.add(radius.binding, action.binding, color.bindings, knob.bindings);
    s.body.append(el('p', { class: 'hint', text: 'Dragging it presses its action (a vector such as move) by how far it is pushed, for touch screens.' }));
    return s.root;
  }

  private buildNavSurface(obj: GameObject, ns: NavMeshSurface): HTMLElement {
    const ed = this.editor;
    const bake = button('Bake', () => ed.bakeNavMesh(ns), 'btn btn-small');
    bake.title = 'Bake it now (the viewport shows it while it is selected; the game bakes again when it starts)';
    const s = section('NavMesh Surface', el('span', { class: 'group' }, [bake, button('✕', () => ed.setNavComponent(obj, 'surface', false), 'btn btn-small')]));
    const type = textRow('Agent type', () => ns.agentType, this.undoable(ns, NAV_SURFACE_FIELDS, 'navmesh surface agent type', (v) => (ns.agentType = v.trim())));
    type.row.title = 'Agents (and queries) of this type walk on it; empty is the default type';
    const radius = numberRow('Agent radius', () => ns.agentRadius, this.undoable(ns, NAV_SURFACE_FIELDS, 'navmesh surface agent radius', (v) => (ns.agentRadius = v)), { step: 0.05, min: 0 });
    radius.row.title = 'How far agents keep from walls and edges';
    const height = numberRow('Agent height', () => ns.agentHeight, this.undoable(ns, NAV_SURFACE_FIELDS, 'navmesh surface agent height', (v) => (ns.agentHeight = v)), { step: 0.1, min: 0.05 });
    height.row.title = 'Headroom agents need';
    const slope = numberRow('Max slope °', () => ns.maxSlope, this.undoable(ns, NAV_SURFACE_FIELDS, 'navmesh surface max slope °', (v) => (ns.maxSlope = v)), { step: 1, min: 0, max: 89 });
    const step = numberRow('Step height', () => ns.stepHeight, this.undoable(ns, NAV_SURFACE_FIELDS, 'navmesh surface step height', (v) => (ns.stepHeight = v)), { step: 0.05, min: 0 });
    step.row.title = 'Highest step agents climb';
    const cell = numberRow('Cell size', () => ns.cellSize, this.undoable(ns, NAV_SURFACE_FIELDS, 'navmesh surface cell size', (v) => (ns.cellSize = v)), { step: 0.05, min: 0.01, max: 10 });
    cell.row.title = 'Width of the voxels the scene is measured in: smaller follows the geometry closer and bakes slower';
    const cellH = numberRow('Cell height', () => ns.cellHeight, this.undoable(ns, NAV_SURFACE_FIELDS, 'navmesh surface cell height', (v) => (ns.cellHeight = v)), { step: 0.05, min: 0.01, max: 10 });
    const island = numberRow('Min area m²', () => ns.minIslandArea, this.undoable(ns, NAV_SURFACE_FIELDS, 'navmesh surface min area m²', (v) => (ns.minIslandArea = v)), { step: 0.5, min: 0 });
    island.row.title = 'Walkable areas smaller than this are dropped: tops of props, gaps between them';
    const geometry = selectRow('Bake from', [...NAV_GEOMETRIES], () => ns.geometry, this.undoable(ns, NAV_SURFACE_FIELDS, 'navmesh surface bake from', (v) => (ns.geometry = v as NavGeometry)), (o) => (o === 'meshes' ? 'Meshes' : 'Static colliders'));
    const include = selectRow('Include', [...NAV_INCLUDES], () => ns.include, this.undoable(ns, NAV_SURFACE_FIELDS, 'navmesh surface include', (v) => (ns.include = v as NavInclude)), (o) => (o === 'scene' ? 'The whole scene' : 'This object and its children'));
    s.body.append(type.row, radius.row, height.row, slope.row, step.row, cell.row, cellH.row, island.row, geometry.row, include.row);
    this.add(type.binding, radius.binding, height.binding, slope.binding, step.binding, cell.binding, cellH.binding, island.binding, geometry.binding, include.binding);
    const stats = el('p', { class: 'hint nav-stats' });
    let shown = '';
    this.add({
      sync: () => {
        const d = ns.data;
        const text = !d
          ? ns.baked
            ? 'Nothing to walk on: no meshes found (static colliders, with Bake from colliders).'
            : 'Not baked yet: select it to see it in the viewport, or press Bake. The game bakes it when it starts.'
          : `${Math.round(d.stats.area).toLocaleString()} m² walkable in ${d.stats.islands} ${d.stats.islands === 1 ? 'area' : 'areas'}, ` +
            `${d.stats.pieces} ${d.stats.pieces === 1 ? 'piece' : 'pieces'} · baked in ${Math.max(1, Math.round(d.stats.ms))} ms` +
            (d.warnings.length ? `\n${d.warnings.join('\n')}` : '');
        if (text !== shown) stats.textContent = shown = text;
      },
    });
    s.body.append(
      stats,
      el('p', {
        class: 'hint',
        text: "Agents of its type walk on what it bakes from what stands still: not agents, characters, moving bodies or obstacles. It doesn't move with its object.",
      }),
    );
    return s.root;
  }

  private buildNavAgent(obj: GameObject, a: NavMeshAgent): HTMLElement {
    const ed = this.editor;
    const s = section('NavMesh Agent', button('✕', () => ed.setNavComponent(obj, 'agent', false), 'btn btn-small'));
    const type = textRow('Agent type', () => a.agentType, this.undoable(a, NAV_AGENT_FIELDS, 'navmesh agent agent type', (v) => (a.agentType = v.trim())));
    type.row.title = 'It walks on the NavMesh Surface of this type';
    const speed = numberRow('Speed', () => a.speed, this.undoable(a, NAV_AGENT_FIELDS, 'navmesh agent speed', (v) => (a.speed = v)), { step: 0.1, min: 0 });
    const accel = numberRow('Acceleration', () => a.acceleration, this.undoable(a, NAV_AGENT_FIELDS, 'navmesh agent acceleration', (v) => (a.acceleration = v)), { step: 0.5, min: 0 });
    const turn = numberRow('Angular speed', () => a.angularSpeed, this.undoable(a, NAV_AGENT_FIELDS, 'navmesh agent angular speed', (v) => (a.angularSpeed = v)), { step: 10, min: 0 });
    turn.row.title = 'Degrees per second';
    const stop = numberRow('Stopping distance', () => a.stoppingDistance, this.undoable(a, NAV_AGENT_FIELDS, 'navmesh agent stopping distance', (v) => (a.stoppingDistance = v)), { step: 0.05, min: 0 });
    const brake = checkboxRow('Auto braking', () => a.autoBraking, this.undoable(a, NAV_AGENT_FIELDS, 'navmesh agent auto braking', (v) => (a.autoBraking = v)));
    brake.row.title = 'Slows down to stop at its destination (off: arrives at speed, for waypoints)';
    const pos = checkboxRow('Update position', () => a.updatePosition, this.undoable(a, NAV_AGENT_FIELDS, 'navmesh agent update position', (v) => (a.updatePosition = v)));
    pos.row.title = 'Moves its object (off: scripts read nextPosition and move it)';
    const rot = checkboxRow('Update rotation', () => a.updateRotation, this.undoable(a, NAV_AGENT_FIELDS, 'navmesh agent update rotation', (v) => (a.updateRotation = v)));
    rot.row.title = 'Turns its object (local −Z) toward where it goes';
    const avoid = checkboxRow('Avoidance', () => a.avoidance, this.undoable(a, NAV_AGENT_FIELDS, 'navmesh agent avoidance', (v) => (a.avoidance = v)));
    avoid.row.title = "Steers round other agents and obstacles that don't carve";
    const priority = numberRow('Priority', () => a.avoidancePriority, this.undoable(a, NAV_AGENT_FIELDS, 'navmesh agent priority', (v) => (a.avoidancePriority = Math.round(v))), { step: 1, min: 0, max: 99 });
    priority.row.title = 'Lower matters more: others give way to it';
    const offset = numberRow('Base offset', () => a.baseOffset, this.undoable(a, NAV_AGENT_FIELDS, 'navmesh agent base offset', (v) => (a.baseOffset = v)), { step: 0.05 });
    offset.row.title = 'How far above the navmesh its object stands (half the height of a model centered on its object)';
    s.body.append(type.row, speed.row, accel.row, turn.row, stop.row, brake.row, pos.row, rot.row, avoid.row, priority.row, offset.row);
    this.add(type.binding, speed.binding, accel.binding, turn.binding, stop.binding, brake.binding, pos.binding, rot.binding, avoid.binding, priority.binding, offset.binding);
    s.body.append(el('p', { class: 'hint', text: 'In Play it walks to where scripts send it: this.object.getComponent(NavMeshAgent).setDestination(point).' }));
    return s.root;
  }

  private buildNavObstacle(obj: GameObject, o: NavMeshObstacle): HTMLElement {
    const ed = this.editor;
    const s = section('NavMesh Obstacle', button('✕', () => ed.setNavComponent(obj, 'obstacle', false), 'btn btn-small'));
    const shape = selectRow('Shape', [...NAV_OBSTACLE_SHAPES], () => o.shape, this.undoable(o, NAV_OBSTACLE_FIELDS, 'navmesh obstacle shape', (v) => (o.shape = v as NavObstacleShape)), (v) => (v === 'box' ? 'Box' : 'Cylinder'));
    const center = vec3Row('Center', () => o.center, this.undoable(o, NAV_OBSTACLE_FIELDS, 'navmesh obstacle center', (v) => (o.center = v)), { step: 0.05 });
    const size = vec3Row('Size', () => o.size, this.undoable(o, NAV_OBSTACLE_FIELDS, 'navmesh obstacle size', (v) => (o.size = v.map((c) => Math.max(0, c)) as typeof v)), { step: 0.1 });
    size.row.title = 'Box: its size; cylinder: diameter (x) and height (y)';
    const carve = checkboxRow('Carve', () => o.carve, this.undoable(o, NAV_OBSTACLE_FIELDS, 'navmesh obstacle carve', (v) => (o.carve = v)));
    carve.row.title = 'Cut out of the navmesh, again when it moves (off: agents steer round it)';
    s.body.append(shape.row, center.row, size.row, carve.row);
    this.add(shape.binding, center.bindings, size.bindings, carve.binding);
    s.body.append(el('p', { class: 'hint', text: "Agents can't walk through it. Its object's meshes aren't baked into the navmesh: it stands for them." }));
    return s.root;
  }

  private buildStreamer(obj: GameObject, st: SceneStreamer): HTMLElement {
    const ed = this.editor;
    const s = section('Scene Streamer', button('✕', () => ed.setSceneStreamer(obj, false), 'btn btn-small'));
    const names = ed.project.project.scenes.map((sc) => sc.name);
    // A name that isn't a scene (renamed, or typed by hand) stays listed, so it's visible.
    const options = [...new Set(['', ...names, st.sceneName])];
    const scene = selectRow('Scene', options, () => st.sceneName, this.undoable(st, STREAMER_FIELDS, 'scene streamer scene', (v) => (st.sceneName = v)), (o) => o || '(none)');
    const radius = numberRow('Radius', () => st.radius, this.undoable(st, STREAMER_FIELDS, 'scene streamer radius', (v) => (st.radius = v)), { step: 1, min: 0 });
    const target = textRow('Target', () => st.target, this.undoable(st, STREAMER_FIELDS, 'scene streamer target', (v) => (st.target = v.trim())));
    target.row.title = 'The object whose distance counts, by name (the player); empty: the active camera';
    s.body.append(scene.row, radius.row, target.row);
    this.add(scene.binding, radius.binding, target.binding);
    const built = ed.project.project.buildScenes().some((sc) => sc.name === st.sceneName);
    s.body.append(
      el('p', {
        class: 'hint',
        text: st.sceneName && !built
          ? `${st.sceneName} isn't in the build (File → Build…), so it can't be streamed in.`
          : 'In Play, the scene loads under its own object here when the target comes within the radius (inner circle) and unloads past the outer one.',
      }),
    );
    return s.root;
  }

  private buildLayout(l: Layout2D): HTMLElement {
    const s = section('Layout 2D');
    const direction = selectRow('Direction', [...LAYOUT_DIRECTIONS], () => l.direction, this.undoable(l, LAYOUT2D_FIELDS, 'layout direction', (v) => (l.direction = v as LayoutDirection)));
    const spacing = numberRow('Spacing', () => l.spacing, this.undoable(l, LAYOUT2D_FIELDS, 'layout spacing', (v) => (l.spacing = v)), { step: 1 });
    const align = selectRow('Align', [...LAYOUT_ALIGNS], () => l.align, this.undoable(l, LAYOUT2D_FIELDS, 'layout align', (v) => (l.align = v as LayoutAlign)));
    s.body.append(direction.row, spacing.row, align.row);
    this.add(direction.binding, spacing.binding, align.binding);
    s.body.append(el('p', { class: 'hint', text: "Stacks this object's 2D children, centered on it; it sets their positions." }));
    return s.root;
  }

  private buildAudioSource(obj: GameObject, src: AudioSource): HTMLElement {
    const ed = this.editor;
    const s = section('Audio Source', button('✕', () => ed.setAudioSource(obj, false), 'btn btn-small'));
    const presets = Object.keys(SFX_PRESETS) as SfxPresetName[];
    const clipValue = (): string => {
      const ref = src.clip?.ref;
      if (!ref) return src.clip ? 'runtime' : '';
      if ('asset' in ref) return `asset:${ref.asset}`;
      const key = ref.sfx.join(',');
      return `synth:${presets.find((p) => packSfx(SFX_PRESETS[p]).join(',') === key) ?? 'custom'}`;
    };
    const current = clipValue();
    const options: { value: string; label: string }[] = [
      { value: '', label: 'None' },
      ...presets.map((p) => ({ value: `synth:${p}`, label: `Synth: ${p}` })),
      ...ed.project.audioAssets().map((a) => ({ value: `asset:${a.id}`, label: a.name })),
    ];
    if (current === 'synth:custom') options.push({ value: current, label: 'Synth: varied' });
    if (current === 'runtime') options.push({ value: current, label: `${src.clip!.name} (not saved)` });
    const clipSelect = el('select', { class: 'audio-clip', 'aria-label': 'Clip' }, options.map((o) => el('option', { value: o.value, text: o.label })));
    clipSelect.value = current;
    clipSelect.addEventListener('change', () => {
      const v = clipSelect.value;
      if (v === '') src.clip = null;
      else if (v.startsWith('synth:') && v.slice(6) in SFX_PRESETS) src.clip = AudioClip.synth(SFX_PRESETS[v.slice(6) as SfxPresetName], v.slice(6));
      else if (v.startsWith('asset:')) src.clip = ed.project.audioClip(v.slice(6));
      this.refresh();
      this.preview(src);
    });
    const preview = button('▶', () => this.preview(src), 'btn btn-small audio-preview');
    preview.title = 'Preview';
    const controls = [clipSelect, preview];
    const sfx = src.clip?.sfx;
    if (sfx) {
      const vary = button('Vary', () => {
        src.clip = AudioClip.synth(mutateSfx(sfx, Math.floor(Math.random() * 1e6) + 1), src.clip!.name);
        this.refresh();
        this.preview(src);
      }, 'btn btn-small audio-vary');
      vary.title = 'A random variation of this sound';
      controls.push(vary);
    }
    const clipRow = el('div', { class: 'row' }, [el('label', { class: 'row-label', text: 'Clip' }), el('div', { class: 'row-controls' }, controls)]);
    const volume = sliderRow('Volume', () => src.volume, this.undoable(src, [...AUDIO_SOURCE_FIELDS, 'bus'], 'audio source volume', (v) => (src.volume = v)), 0, 2, 0.01);
    const pitch = sliderRow('Pitch', () => src.pitch, this.undoable(src, [...AUDIO_SOURCE_FIELDS, 'bus'], 'audio source pitch', (v) => (src.pitch = v)), 0.25, 4, 0.01);
    const loop = checkboxRow('Loop', () => src.loop, this.undoable(src, [...AUDIO_SOURCE_FIELDS, 'bus'], 'audio source loop', (v) => (src.loop = v)));
    const onStart = checkboxRow('Play on start', () => src.playOnStart, this.undoable(src, [...AUDIO_SOURCE_FIELDS, 'bus'], 'audio source play on start', (v) => (src.playOnStart = v)));
    const spatial = checkboxRow('Spatial', () => src.spatial, this.undoable(src, [...AUDIO_SOURCE_FIELDS, 'bus'], 'audio source spatial', (v) => {
      src.spatial = v;
      this.refresh();
    }));
    // The project's buses (☰ → Audio Mixer…); a name that isn't set up stays listed, so it's visible.
    const busNames = [...new Set(['', ...ed.project.project.audio.buses.map((b) => b.name), src.bus])];
    const bus = selectRow('Bus', busNames, () => src.bus, this.undoable(src, [...AUDIO_SOURCE_FIELDS, 'bus'], 'audio source bus', (v) => (src.bus = v)), (o) => o || 'Master');
    bus.row.title = 'The mixer bus it plays through (☰ → Audio Mixer… sets their volumes)';
    s.body.append(clipRow, volume.row, pitch.row, loop.row, onStart.row, spatial.row, bus.row);
    this.add(volume.binding, pitch.binding, loop.binding, onStart.binding, spatial.binding, bus.binding);
    if (src.spatial) {
      const min = numberRow('Min distance', () => src.minDistance, this.undoable(src, [...AUDIO_SOURCE_FIELDS, 'bus'], 'audio source min distance', (v) => (src.minDistance = Math.min(v, src.maxDistance))), { step: 0.5, min: 0.01, max: 10000 });
      const max = numberRow('Max distance', () => src.maxDistance, this.undoable(src, [...AUDIO_SOURCE_FIELDS, 'bus'], 'audio source max distance', (v) => (src.maxDistance = Math.max(v, src.minDistance))), { step: 1, min: 0.02, max: 10000 });
      s.body.append(min.row, max.row);
      this.add(min.binding, max.binding);
    }
    const clip = src.clip;
    const length = !clip ? '' : clip.streamed ? `Streamed${clip.duration ? `, ${clip.duration.toFixed(2)} s` : ''}. ` : `${clip.duration.toFixed(2)} s. `;
    s.body.append(el('p', {
      class: 'hint',
      text: `${length}Sounds play in Play mode; scripts call play() or playOneShot(). ` +
        (src.spatial ? 'Spatial: heard from the object, fading out at the max distance.' : 'Not spatial: the same volume everywhere.'),
    }));
    return s.root;
  }

  private buildAnimator(obj: GameObject, a: Animator): HTMLElement {
    const ed = this.editor;
    const s = section('Animator', button('✕', () => ed.setAnimator(obj, null), 'btn btn-small'));
    const machine = a.layers.some((l) => l.states.length);
    // '' plays the first clip; a name that's missing (its model changed) is kept until another clip is picked.
    const names = a.clips.map((c) => c.name);
    const speed = numberRow('Speed', () => a.speed, this.undoable(a, ANIMATOR_FIELDS, 'animator speed', (v) => (a.speed = v)), { step: 0.1, min: -10, max: 10 });
    const onStart = checkboxRow('Play on start', () => a.playOnStart, this.undoable(a, ANIMATOR_FIELDS, 'animator play on start', (v) => (a.playOnStart = v)));
    if (!a.layers[0]?.states.length) {
      const options = ['', ...names, ...(a.clip && !names.includes(a.clip) ? [a.clip] : [])];
      const clip = selectRow('Clip', options, () => a.clip, this.undoable(a, ANIMATOR_FIELDS, 'animator clip', (v) => (a.clip = v)), (v) => (v === '' ? 'First' : names.includes(v) ? v : `${v} (missing)`));
      const loop = checkboxRow('Loop', () => a.loop, this.undoable(a, ANIMATOR_FIELDS, 'animator loop', (v) => (a.loop = v)));
      s.body.append(clip.row, loop.row);
      this.add(clip.binding, loop.binding);
    }
    s.body.append(speed.row, onStart.row);
    this.add(speed.binding, onStart.binding);
    // Root motion: the bone is one the clips move; '' picks the shallowest (shown with what it picks).
    const rootMotion = checkboxRow('Root motion', () => a.rootMotion, this.undoable(a, ANIMATOR_FIELDS, 'animator root motion', (v) => {
      a.rootMotion = v;
      this.refresh();
    }));
    s.body.append(rootMotion.row);
    this.add(rootMotion.binding);
    if (a.rootMotion) {
      const moved = [...new Set(a.clips.flatMap((c) => c.channels.filter((ch) => ch.property === 'position' && ch.path && !ch.path.startsWith('..')).map((ch) => ch.path)))];
      const saved = a.rootBone;
      a.rootBone = '';
      const auto = a.rootBonePath;
      a.rootBone = saved;
      const options = ['', ...moved, ...(saved && !moved.includes(saved) ? [saved] : [])];
      const bone = selectRow('Root bone', options, () => a.rootBone, this.undoable(a, ANIMATOR_FIELDS, 'animator root bone', (v) => (a.rootBone = v)), (v) => (v === '' ? `Auto${auto ? ` (${auto})` : ': none'}` : moved.includes(v) ? v : `${v} (not moved)`));
      s.body.append(bone.row);
      this.add(bone.binding);
    }

    // The state machine as JSON until there's a graph editor: applied while it parses, the panel rebuilt on leaving it.
    let text = JSON.stringify({ parameters: a.parameters, layers: a.layers }, null, 2);
    const status = el('p', { class: 'hint animator-status' });
    const json = textAreaRow('States', () => text, this.undoable(a, ['parameters', 'layers'], 'animator states', (v) => {
      text = v;
      let raw: unknown;
      try {
        raw = JSON.parse(v);
      } catch {
        status.textContent = 'Not valid JSON yet: nothing applied.';
        return;
      }
      const problems: string[] = [];
      const doc = raw && typeof raw === 'object' ? (raw as { parameters?: unknown; layers?: unknown }) : {};
      a.parameters = readAnimatorParameters(doc.parameters, (m) => problems.push(m));
      a.layers = readAnimatorLayers(doc.layers, (m) => problems.push(m));
      status.textContent = problems.length ? `Applied, skipping: ${problems.join('; ')}.` : 'Applied.';
    }));
    const area = json.row.querySelector('textarea')!;
    area.classList.add('json', 'animator-json');
    area.rows = Math.min(16, Math.max(3, text.split('\n').length));
    area.addEventListener('change', () => this.refresh());
    s.body.append(json.row, status);
    this.add(json.binding);

    // Parameters: their defaults while editing, the live values during Play.
    const playing = () => ed.engine.playing;
    for (const p of a.parameters) {
      if (p.type === 'trigger') {
        s.body.append(row(p.name, button('Set', () => playing() && a.setTrigger(p.name), 'btn btn-small')));
      } else if (p.type === 'bool') {
        const r = checkboxRow(p.name, () => (playing() ? a.getBool(p.name) : p.default === true), this.undoable(p, ['default'], `animator parameter ${String(p.name).toLowerCase()}`, (v) => (playing() ? a.setBool(p.name, v) : (p.default = v))));
        s.body.append(r.row);
        this.add(r.binding);
      } else {
        const int = p.type === 'int';
        const r = numberRow(p.name, () => (playing() ? a.getFloat(p.name) : Number(p.default ?? 0)), this.undoable(p, ['default'], `animator parameter ${String(p.name).toLowerCase()}`, (v) => {
          const x = int ? Math.trunc(v) : v;
          if (playing()) a.setFloat(p.name, x);
          else p.default = x;
        }), { step: int ? 1 : 0.1, precision: int ? 0 : 3 });
        s.body.append(r.row);
        this.add(r.binding);
      }
    }

    const state = el('p', { class: 'hint animator-state' });
    const list = a.clips.map((c) => `${c.name} (${c.duration.toFixed(2)} s)`).join(', ');
    const idle = `${a.clips.length ? `Clips: ${list}. ` : 'No clips. '}` +
      (machine ? 'Each layer runs its state machine in Play mode; scripts set parameters (setFloat, setTrigger…).' : 'Animations play in Play mode; scripts call play(\'name\') or crossFade(\'name\', seconds).');
    this.add({
      sync: () => {
        let t = idle;
        if (playing()) {
          const layers = Math.max(1, a.layers.length);
          const parts: string[] = [];
          for (let i = 0; i < layers; i++) {
            const info = a.stateInfo(i);
            if (info) parts.push(`${a.layers[i]?.name ?? 'Base'}: ${info.name} ${Math.round((info.normalizedTime % 1) * 100)}%`);
          }
          t = parts.length ? `Playing ${parts.join(' · ')}.` : 'Stopped.';
        }
        if (state.textContent !== t) state.textContent = t;
      },
    });
    s.body.append(state);
    return s.root;
  }

  /** Plays the source's clip with its volume and pitch, as a 2D sound (the editor isn't playing the scene). */
  private preview(src: AudioSource): void {
    if (!src.clip) return;
    audio.resume();
    this.previewVoice?.stop();
    this.previewVoice = audio.play(src.clip, { volume: src.volume, pitch: src.pitch });
  }

  /** 'Collides with': a toggle per layer. */
  private layerMaskRow(rb: { collidesWith: number }): HTMLElement {
    const boxes = Array.from({ length: LAYER_COUNT }, (_, i) => {
      const box = el('input', { type: 'checkbox', title: `Layer ${i}`, 'aria-label': `Collides with layer ${i}` });
      box.addEventListener('change', this.undoable(rb, ['collidesWith'], 'collides with', () => (rb.collidesWith = box.checked ? rb.collidesWith | (1 << i) : rb.collidesWith & ~(1 << i))));
      return box;
    });
    this.add({ sync: () => boxes.forEach((b, i) => (b.checked = (rb.collidesWith & (1 << i)) !== 0)) });
    return row('Collides with', el('div', { class: 'layer-mask' }, boxes));
  }

  private buildParticles(obj: GameObject, ps: ParticleSystem): HTMLElement {
    const ed = this.editor;
    const restart = button('↻', () => {
      ps.clear();
      ps.play();
    }, 'btn btn-small');
    restart.title = 'Start the effect over';
    restart.setAttribute('aria-label', 'Restart the particle system');
    const s = section('Particle System', el('span', { class: 'group' }, [restart, button('✕', () => ed.setParticleSystem(obj, false), 'btn btn-small')]));
    const sub = (text: string) => s.body.append(el('div', { class: 'section-sub', text }));
    const put = (...rows: ({ row: HTMLElement; binding?: Binding; bindings?: Binding[] })[]) => {
      for (const r of rows) {
        s.body.append(r.row);
        if (r.binding) this.add(r.binding);
        if (r.bindings) this.add(r.bindings);
      }
    };
    // A linear color, with its opacity: what the particles are tinted (and fade) with.
    const color = (label: string, get: () => Vec4, set: (c: Vec4) => void) => {
      const c = colorRow(label, () => linearToHex([get()[0], get()[1], get()[2]]), this.undoable(ps, PARTICLE_FIELDS, `particles ${String(label).toLowerCase()}`, (hex) => {
        const v = hexToLinear(hex);
        set([v[0], v[1], v[2], get()[3]]);
      }));
      const alpha = numberInput(() => get()[3], (a) => {
        const v = get();
        set([v[0], v[1], v[2], a]);
      }, { step: 0.05, min: 0, max: 1, precision: 2 });
      alpha.input.title = 'Opacity';
      alpha.input.classList.add('alpha');
      c.row.querySelector('.row-controls')!.append(alpha.input);
      return { row: c.row, bindings: [c.binding, alpha.binding] };
    };

    sub('Emission');
    const rate = numberRow('Rate', () => ps.rate, this.undoable(ps, PARTICLE_FIELDS, 'particles rate', (v) => (ps.rate = v)), { step: 1, min: 0 });
    rate.row.title = 'Particles per second';
    const burst = numberRow('Burst', () => ps.burst, this.undoable(ps, PARTICLE_FIELDS, 'particles burst', (v) => (ps.burst = Math.round(v))), { step: 1, min: 0, precision: 0 });
    burst.row.title = 'Particles at once when a cycle starts';
    const duration = numberRow('Duration', () => ps.duration, this.undoable(ps, PARTICLE_FIELDS, 'particles duration', (v) => (ps.duration = v)), { step: 0.1, min: 0.05 });
    duration.row.title = 'Seconds a cycle lasts';
    const max = numberRow('Max particles', () => ps.maxParticles, this.undoable(ps, PARTICLE_FIELDS, 'particles max particles', (v) => (ps.maxParticles = Math.round(v))), { step: 100, min: 1, max: MAX_PARTICLES, precision: 0 });
    put(
      rate,
      burst,
      duration,
      checkboxRow('Looping', () => ps.looping, this.undoable(ps, PARTICLE_FIELDS, 'particles looping', (v) => (ps.looping = v))),
      checkboxRow('Play on start', () => ps.playOnStart, this.undoable(ps, PARTICLE_FIELDS, 'particles play on start', (v) => (ps.playOnStart = v))),
      max,
    );

    sub('Shape');
    put(selectRow('Shape', [...PARTICLE_SHAPES], () => ps.shape, this.undoable(ps, PARTICLE_FIELDS, 'particles shape', (v) => {
      ps.shape = v as ParticleShape;
      this.refresh();
    })));
    if (ps.shape === 'sphere' || ps.shape === 'hemisphere' || ps.shape === 'cone') put(numberRow('Radius', () => ps.radius, this.undoable(ps, PARTICLE_FIELDS, 'particles radius', (v) => (ps.radius = v)), { step: 0.05, min: 0 }));
    if (ps.shape === 'cone') put(numberRow('Angle °', () => ps.angle, this.undoable(ps, PARTICLE_FIELDS, 'particles angle °', (v) => (ps.angle = v)), { step: 1, min: 0, max: 180 }));
    if (ps.shape === 'box') put(vec3Row('Box size', () => ps.box, this.undoable(ps, PARTICLE_FIELDS, 'particles box size', (v) => (ps.box = v)), { step: 0.1, min: 0 }));

    sub('Particles');
    put(
      rangeRow('Lifetime', () => ps.lifetime, this.undoable(ps, PARTICLE_FIELDS, 'particles lifetime', (v) => (ps.lifetime = v)), { step: 0.1, min: 0.01 }),
      rangeRow('Speed', () => ps.speed, this.undoable(ps, PARTICLE_FIELDS, 'particles speed', (v) => (ps.speed = v)), { step: 0.1 }),
      rangeRow('Size', () => ps.size, this.undoable(ps, PARTICLE_FIELDS, 'particles size', (v) => (ps.size = v)), { step: 0.01, min: 0 }),
      numberRow('End size ×', () => ps.endSize, this.undoable(ps, PARTICLE_FIELDS, 'particles end size ×', (v) => (ps.endSize = v)), { step: 0.1, min: 0 }),
      rangeRow('Rotation °', () => ps.rotation, this.undoable(ps, PARTICLE_FIELDS, 'particles rotation °', (v) => (ps.rotation = v)), { step: 5 }),
      rangeRow('Spin °/s', () => ps.spin, this.undoable(ps, PARTICLE_FIELDS, 'particles spin °/s', (v) => (ps.spin = v)), { step: 10 }),
    );

    sub('Color');
    put(
      color('Color', () => ps.color, (c) => (ps.color = c)),
      color('Color 2', () => ps.color2, (c) => (ps.color2 = c)),
      color('End color', () => ps.endColor, (c) => (ps.endColor = c)),
      numberRow('Intensity', () => ps.intensity, this.undoable(ps, PARTICLE_FIELDS, 'particles intensity', (v) => (ps.intensity = v)), { step: 0.1, min: 0 }),
    );

    sub('Forces');
    const gravity = numberRow('Gravity ×', () => ps.gravity, this.undoable(ps, PARTICLE_FIELDS, 'particles gravity ×', (v) => (ps.gravity = v)), { step: 0.1 });
    gravity.row.title = "Times the scene's gravity: 1 falls, a little below 0 rises";
    const noise = numberRow('Turbulence', () => ps.noise, this.undoable(ps, PARTICLE_FIELDS, 'particles turbulence', (v) => (ps.noise = v)), { step: 0.1, min: 0 });
    noise.row.title = 'How hard swirls push the particles (m/s²)';
    put(gravity, numberRow('Drag', () => ps.drag, this.undoable(ps, PARTICLE_FIELDS, 'particles drag', (v) => (ps.drag = v)), { step: 0.1, min: 0 }), noise, numberRow('Swirl size', () => ps.noiseScale, this.undoable(ps, PARTICLE_FIELDS, 'particles swirl size', (v) => (ps.noiseScale = v)), { step: 0.1, min: 0.01 }));

    sub('Look');
    const stretch = numberRow('Stretch', () => ps.stretch, this.undoable(ps, PARTICLE_FIELDS, 'particles stretch', (v) => (ps.stretch = v)), { step: 0.01, min: 0 });
    stretch.row.title = 'Stretches particles along their motion by this many seconds of travel (sparks, rain); 0 keeps them round';
    const input = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,.hdr,.ktx2', hidden: true });
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      input.value = '';
      const texture = await ed.importImage(file);
      if (texture) ed.setParticleTexture(obj, texture);
    });
    const texture = row(
      'Texture',
      el('span', { class: 'tex-name', text: ps.texture?.name ?? 'soft dot' }),
      button('Load…', () => input.click(), 'btn btn-small'),
      button('✕', () => ed.setParticleTexture(obj, null), 'btn btn-small'),
      input,
    );
    put(
      selectRow('Blend', [...PARTICLE_BLENDS], () => ps.blend, this.undoable(ps, PARTICLE_FIELDS, 'particles blend', (v) => (ps.blend = v as ParticleBlend))),
      stretch,
      { row: texture },
      selectRow('Space', [...PARTICLE_SPACES], () => ps.space, this.undoable(ps, PARTICLE_FIELDS, 'particles space', (v) => (ps.space = v as ParticleSpace))),
    );
    s.body.append(
      el('p', {
        class: 'hint',
        text:
          "Shapes emit around the object's local +Y. It previews here; in Play it starts by itself (Play on start) or from a script: " +
          'play(), stop(), emit(count), clear().',
      }),
    );
    return s.root;
  }

  /** An LOD group: a screen size per child level, whether it vanishes past the last, and the level drawn now. */
  private buildLODGroup(obj: GameObject, g: LODGroup): HTMLElement {
    const ed = this.editor;
    const s = section('LOD Group', button('✕', () => ed.setLODGroup(obj, false), 'btn btn-small'));
    const count = Math.max(g.levels.length, obj.children.length);
    for (let i = 0; i < count; i++) {
      const child = obj.children[i];
      const name = child ? child.name : '(no child)';
      if (i >= g.levels.length) {
        s.body.append(el('p', { class: 'hint', text: `${name}: always drawn (past the levels)` }));
        continue;
      }
      const row = numberRow(`${i}  ${name}`, () => g.levels[i], this.undoable(g, LOD_GROUP_FIELDS, 'lod group level', (v) => {
        g.levels = g.levels.map((x, k) => (k === i ? Math.max(0, v) : x));
      }), { step: 0.01, min: 0, max: 10, precision: 3 });
      row.row.title = 'Drawn while the group covers at least this much of half the screen\'s height';
      s.body.append(row.row);
      this.add(row.binding);
    }
    const levelButtons = el('div', { class: 'row' }, [
      button('＋ Level', this.undoable(g, LOD_GROUP_FIELDS, 'lod group add level', () => (g.levels = [...g.levels, (g.levels[g.levels.length - 1] ?? 0.2) / 2])), 'btn btn-small'),
      button('− Level', this.undoable(g, LOD_GROUP_FIELDS, 'lod group remove level', () => (g.levels = g.levels.slice(0, -1))), 'btn btn-small'),
    ]);
    const cull = checkboxRow('Cull below last', () => g.cull, this.undoable(g, LOD_GROUP_FIELDS, 'lod group cull', (v) => (g.cull = v)));
    s.body.append(levelButtons, cull.row);
    this.add(cull.binding);
    const now = el('p', { class: 'hint lod-group-now' });
    const update = () => (now.textContent = g._level < 0 ? 'Now: nothing (culled)' : `Now: level ${g._level} (${obj.children[g._level]?.name ?? '?'})`);
    update();
    this.add({ sync: update });
    s.body.append(now, el('p', { class: 'hint', text: 'The children are the levels, the most detailed first: only one is drawn, by the group\'s size on screen.' }));
    return s.root;
  }

  private buildWater(obj: GameObject, w: WaterVolume): HTMLElement {
    const ed = this.editor;
    const s = section('Water Volume', button('✕', () => ed.setWaterVolume(obj, false), 'btn btn-small'));
    const center = vec3Row('Center', () => w.center, this.undoable(w, WATER_FIELDS, 'water center', (v) => (w.center = v)), { step: 0.05 });
    const size = vec3Row('Size', () => vec3.scale(w.halfExtents, 2), this.undoable(w, WATER_FIELDS, 'water size', (v) => (w.halfExtents = vec3.max(vec3.scale(v, 0.5), [1e-3, 1e-3, 1e-3]))), { step: 0.1 });
    const density = numberRow('Density', () => w.density, this.undoable(w, WATER_FIELDS, 'water density', (v) => (w.density = v)), { step: 0.1, min: 0 });
    density.row.title = 'Mass per cubic unit: a body floats when its mass is less than this times its volume';
    const linDrag = numberRow('Linear drag', () => w.linearDrag, this.undoable(w, WATER_FIELDS, 'water linear drag', (v) => (w.linearDrag = v)), { step: 0.1, min: 0 });
    const angDrag = numberRow('Angular drag', () => w.angularDrag, this.undoable(w, WATER_FIELDS, 'water angular drag', (v) => (w.angularDrag = v)), { step: 0.1, min: 0 });
    const flow = vec3Row('Flow', () => w.flow, this.undoable(w, WATER_FIELDS, 'water flow', (v) => (w.flow = v)), { step: 0.1 });
    s.body.append(center.row, size.row, density.row, linDrag.row, angDrag.row, flow.row);
    this.add(center.bindings, size.bindings, density.binding, linDrag.binding, angDrag.binding, flow.bindings);
    s.body.append(el('p', { class: 'hint', text: 'Dynamic bodies in the box float or sink by their mass for their size, slowed by drag and carried by the flow. The surface is the top of the box.' }));
    return s.root;
  }

  private buildTerrain(obj: GameObject, t: Terrain): HTMLElement {
    const ed = this.editor;
    const s = section('Terrain', button('✕', () => ed.removeTerrain(obj), 'btn btn-small'));
    const size = numberRow('Size', () => t.size, this.undoable(t, TERRAIN_FIELDS, 'terrain size', (v) => (t.size = Math.max(0.01, v))), { step: 1, min: 0.01 });
    size.row.title = 'Width and depth in meters, centered on the object';
    const tile = numberRow('Texture scale', () => t.textureScale, this.undoable(t, TERRAIN_FIELDS, 'terrain texture scale', (v) => (t.textureScale = Math.max(0.01, v))), { step: 0.5, min: 0.01 });
    tile.row.title = 'Meters per repeat of the material\'s textures';
    s.body.append(size.row, tile.row);
    this.add(size.binding, tile.binding);
    // Sculpting: a tool button starts it (the active one stops it); the brush works with the viewport's left button.
    if (t.data) {
      const sculpting = ed.terrainSculpt === t;
      const brush = ed.sculptBrush;
      const tools = SCULPT_TOOLS.map((tool) => {
        const on = sculpting && brush.tool === tool;
        return button(tool[0].toUpperCase() + tool.slice(1), () => {
          brush.tool = tool;
          ed.setTerrainSculpt(on ? null : t);
          this.refresh();
        }, on ? 'btn btn-small active' : 'btn btn-small');
      });
      const toolRow = row('Sculpt', ...tools);
      toolRow.title = 'Raise, lower, smooth or flatten the ground: drag over it in the viewport';
      s.body.append(toolRow);
      if (sculpting) {
        const radius = numberRow('Brush size', () => brush.radius, (v) => (brush.radius = Math.max(0.1, v)), { step: 0.5, min: 0.1 });
        const strength = numberRow('Strength', () => brush.strength, (v) => (brush.strength = Math.min(1, Math.max(0, v))), { step: 0.05, min: 0, max: 1 });
        s.body.append(radius.row, strength.row);
        this.add(radius.binding, strength.binding);
        s.body.append(el('p', { class: 'hint', text: `Drag over the terrain to ${brush.tool} it${brush.tool === 'flatten' ? ' (to the height where the stroke starts)' : ''}. Each stroke is one undo step. Alt orbits, Shift pans, Esc stops.` }));
      }
      this.buildTerrainLayers(s.body, t);
    }
    const d = t.data;
    const info = d
      ? (() => {
          const [lo, hi] = d.range();
          return `${d.name}: ${d.resolution} × ${d.resolution} cells of ${(t.size / d.resolution).toFixed(2)} m, heights ${lo.toFixed(1)} to ${hi.toFixed(1)} m.`;
        })()
      : 'No heights: give it a .terrain asset (＋ Add → Terrain makes one).';
    s.body.append(el('p', { class: 'hint', text: `${info}${obj.rigidBody?.shape === 'terrain' ? '' : ' A static Rigid Body with the terrain shape makes it solid.'}` }));
    return s.root;
  }

  /**
   * The terrain's splat layers: each one's color, texture, tile and roughness, a 🖌 to paint it, ✕ to remove it; ＋ Layer
   * adds one (the first starts from the object's material). Without layers the material colors the whole terrain.
   */
  private buildTerrainLayers(body: HTMLElement, t: Terrain): void {
    const ed = this.editor;
    const painting = ed.terrainPaint?.terrain === t ? ed.terrainPaint.layer : -1;
    const layersChanged = (label: string, change: () => void) => this.undoable(t, ['layers'], label, () => {
      change();
      ed.setTerrainPaint(null);
      this.refresh();
    })();
    t.layers.forEach((layer, i) => {
      const color = colorRow(`Layer ${i + 1}`, () => linearToHex(layer.color), this.undoable(layer, TERRAIN_LAYER_FIELDS, 'terrain layer color', (hex) => (layer.color = hexToLinear(hex))));
      color.row.querySelector('.row-controls')?.append(
        button('🖌', () => ed.setTerrainPaint(painting === i ? null : t, i), painting === i ? 'btn btn-small active' : 'btn btn-small'),
        button('✕', () => layersChanged('Remove terrain layer', () => (t.layers = t.layers.filter((l) => l !== layer))), 'btn btn-small'),
      );
      const input = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,.hdr,.ktx2', hidden: true });
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file) return;
        input.value = '';
        const texture = await ed.importImage(file);
        if (texture) this.undoable(layer, TERRAIN_LAYER_FIELDS, 'terrain layer texture', () => (layer.texture = texture))();
        this.refresh();
      });
      const texture = row(
        'Texture',
        el('span', { class: 'tex-name', text: layer.texture?.name ?? 'none' }),
        button('Load…', () => input.click(), 'btn btn-small'),
        button('✕', () => {
          this.undoable(layer, TERRAIN_LAYER_FIELDS, 'terrain layer texture', () => (layer.texture = null))();
          this.refresh();
        }, 'btn btn-small'),
        input,
      );
      const tile = numberRow('Tile', () => layer.tile, this.undoable(layer, TERRAIN_LAYER_FIELDS, 'terrain layer tile', (v) => (layer.tile = Math.max(0.01, v))), { step: 0.5, min: 0.01 });
      tile.row.title = 'Meters per repeat of the texture';
      const rough = numberRow('Roughness', () => layer.roughness, this.undoable(layer, TERRAIN_LAYER_FIELDS, 'terrain layer roughness', (v) => (layer.roughness = Math.min(1, Math.max(0, v)))), { step: 0.05, min: 0, max: 1 });
      body.append(color.row, texture, tile.row, rough.row);
      this.add(color.binding, tile.binding, rough.binding);
    });
    if (t.layers.length < TERRAIN_LAYERS) {
      const add = row('', button('＋ Layer', () => layersChanged('Add terrain layer', () => {
        // The first layer starts as what colored the terrain (the material), so adding one changes nothing visible.
        const from = t.drawLayers()[0];
        const next = t.layers.length ? new TerrainLayer({ name: `Layer ${t.layers.length + 1}`, color: [0.35, 0.3, 0.25] }) : new TerrainLayer({ name: 'Layer 1', color: [...from.color] as Vec3, texture: from.texture, tile: from.tile, roughness: from.roughness });
        t.layers = [...t.layers, next];
      }), 'btn btn-small'));
      add.title = 'Splat layers blend over the terrain where they\'re painted (up to four)';
      body.append(add);
    }
    if (painting >= 0) {
      const b = ed.splatBrush;
      const size = numberRow('Brush size', () => b.radius, (v) => (b.radius = Math.max(0.1, v)), { step: 0.5, min: 0.1 });
      const strength = numberRow('Strength', () => b.strength, (v) => (b.strength = Math.min(1, Math.max(0, v))), { step: 0.05, min: 0, max: 1 });
      body.append(size.row, strength.row, el('p', { class: 'hint', text: `Drag over the terrain to paint layer ${painting + 1}. Each stroke is one undo step; Esc stops.` }));
      this.add(size.binding, strength.binding);
    }
  }

  private buildFoliage(obj: GameObject, f: Foliage): HTMLElement {
    const ed = this.editor;
    const s = section('Foliage', button('✕', () => ed.setFoliage(obj, false), 'btn btn-small'));
    // Source: a path, picked from the objects with a mesh under this one (or typed).
    const paths: string[] = [];
    obj.traverse((o) => {
      if (o === obj || !o.mesh) return;
      const p = relativePath(obj, o);
      if (p) paths.push(p);
    });
    const listId = `foliage-sources-${++jointListId}`;
    const source = el('input', { class: 'text', type: 'text', list: listId, placeholder: 'an object with a mesh', spellcheck: 'false' });
    source.addEventListener('change', this.undoable(f, FOLIAGE_FIELDS, 'foliage source', () => {
      f.source = source.value.trim();
      this.refresh();
    }));
    this.add({ sync: () => document.activeElement !== source && source.value !== f.source && (source.value = f.source) });
    s.body.append(row('Source', source, el('datalist', { id: listId }, paths.map((p) => el('option', { value: p })))));
    // The LOD level: another path from the same list, '' for none.
    const lodSource = el('input', { class: 'text', type: 'text', list: listId, placeholder: 'none', spellcheck: 'false' });
    lodSource.addEventListener('change', this.undoable(f, FOLIAGE_FIELDS, 'foliage LOD source', () => {
      f.lodSource = lodSource.value.trim();
      this.refresh();
    }));
    this.add({ sync: () => document.activeElement !== lodSource && lodSource.value !== f.lodSource && (lodSource.value = f.lodSource) });
    const lodRow = row('LOD source', lodSource);
    lodRow.title = 'An object with a simpler mesh, drawn instead past the LOD distance';
    const num = (label: string, field: (typeof FOLIAGE_FIELDS)[number], opts: { step: number; min?: number; max?: number }, title?: string) => {
      const n = numberRow(label, () => f[field] as number, this.undoable(f, FOLIAGE_FIELDS, `foliage ${label.toLowerCase()}`, (v) => ((f as unknown as Record<string, number>)[field] = v)), opts);
      if (title) n.row.title = title;
      s.body.append(n.row);
      this.add(n.binding);
    };
    num('Density', 'density', { step: 0.05, min: 0 }, 'Copies per square meter of surface');
    num('Seed', 'seed', { step: 1 });
    num('Scale min', 'scaleMin', { step: 0.05, min: 0 });
    num('Scale max', 'scaleMax', { step: 0.05, min: 0 });
    num('Lean', 'alignToNormal', { step: 0.05, min: 0, max: 1 }, '0 stands copies upright, 1 leans them with the surface');
    num('Max slope °', 'maxSlope', { step: 1, min: 0, max: 90 });
    num('Min height', 'minHeight', { step: 0.5 });
    num('Max height', 'maxHeight', { step: 0.5 });
    num('Fade start', 'fadeStart', { step: 1, min: 0 }, 'Distance from the camera where copies start thinning out');
    num('Fade end', 'fadeEnd', { step: 1, min: 0 }, 'Distance past which none are drawn');
    s.body.append(lodRow);
    if (f.lodSource) num('LOD distance', 'lodDistance', { step: 1, min: 0 }, 'Distance from the camera past which copies draw the LOD mesh');
    num('Wind', 'windStrength', { step: 0.01, min: 0 }, 'How far the wind sways a point 1 m above the mesh\'s origin, in meters');
    num('Wind speed', 'windSpeed', { step: 0.05, min: 0 }, 'Sways per second');
    num('Wind toward °', 'windDirection', { step: 5 }, '0 blows toward +X, 90 toward −Z');
    const shadows = checkboxRow('Cast shadows', () => f.castShadows, this.undoable(f, FOLIAGE_FIELDS, 'foliage cast shadows', (v) => (f.castShadows = v)));
    s.body.append(shadows.row);
    this.add(shadows.binding);
    // Painting where it grows: the density mask.
    const painting = ed.foliagePaint === f;
    const paintRow = row(
      'Mask',
      button(painting ? 'Stop painting' : '🖌 Paint', () => ed.setFoliagePaint(painting ? null : f), painting ? 'btn btn-small active' : 'btn btn-small'),
      ...(f.mask ? [button('Clear', () => ed.clearFoliageMask(f), 'btn btn-small')] : []),
    );
    paintRow.title = 'Paint where copies grow: drag over the surface in the viewport';
    s.body.append(paintRow);
    if (painting) {
      const brush = ed.paintBrush;
      const size = numberRow('Brush size', () => brush.radius, (v) => (brush.radius = Math.max(0.1, v)), { step: 0.5, min: 0.1 });
      const strength = numberRow('Strength', () => brush.strength, (v) => (brush.strength = Math.min(1, Math.max(0, v))), { step: 0.05, min: 0, max: 1 });
      const erase = checkboxRow('Erase', () => brush.erase, (v) => (brush.erase = v));
      s.body.append(size.row, strength.row, erase.row);
      this.add(size.binding, strength.binding, erase.binding);
      s.body.append(el('p', { class: 'hint', text: 'Drag over the surface to paint copies in (or, with Erase, out). Alt orbits, Shift pans, Esc stops.' }));
    }
    const look = f.look();
    const status = !f.source
      ? 'Pick the object whose mesh and material to scatter (an inactive child works).'
      : !f.sourceObject()
        ? `No object at "${f.source}".`
        : !look
          ? `${f.sourceObject()!.name} has no mesh and material.`
          : `${f.instances().count.toLocaleString()} copies of ${look.mesh.name} over ${f.surface().length} mesh${f.surface().length === 1 ? '' : 'es'}${f.instances().capped ? ' (the most one Foliage holds)' : ''}.`;
    s.body.append(el('p', { class: 'hint', text: status }));
    return s.root;
  }

  private buildCharacter(obj: GameObject, cc: CharacterController): HTMLElement {
    const ed = this.editor;
    const s = section('Character Controller', button('✕', () => ed.setCharacterController(obj, false), 'btn btn-small'));
    const center = vec3Row('Center', () => cc.center, this.undoable(cc, CHARACTER_FIELDS, 'character controller center', (v) => (cc.center = v)), { step: 0.05 });
    const radius = numberRow('Radius', () => cc.radius, this.undoable(cc, CHARACTER_FIELDS, 'character controller radius', (v) => (cc.radius = v)), { step: 0.05, min: 0.01 });
    const height = numberRow('Height', () => cc.height, this.undoable(cc, CHARACTER_FIELDS, 'character controller height', (v) => (cc.height = v)), { step: 0.05, min: 0.02 });
    const step = numberRow('Step height', () => cc.stepHeight, this.undoable(cc, CHARACTER_FIELDS, 'character controller step height', (v) => (cc.stepHeight = v)), { step: 0.05, min: 0 });
    const slope = numberRow('Slope limit °', () => cc.slopeLimit, this.undoable(cc, CHARACTER_FIELDS, 'character controller slope limit °', (v) => (cc.slopeLimit = v)), { step: 1, min: 0, max: 89 });
    const snap = numberRow('Snap to ground', () => cc.snapToGround, this.undoable(cc, CHARACTER_FIELDS, 'character controller snap to ground', (v) => (cc.snapToGround = v)), { step: 0.05, min: 0 });
    const skin = numberRow('Skin width', () => cc.skinWidth, this.undoable(cc, CHARACTER_FIELDS, 'character controller skin width', (v) => (cc.skinWidth = v)), { step: 0.005, min: 0.001 });
    const push = checkboxRow('Push bodies', () => cc.pushBodies, this.undoable(cc, CHARACTER_FIELDS, 'character controller push bodies', (v) => (cc.pushBodies = v)));
    const mass = numberRow('Mass', () => cc.mass, this.undoable(cc, CHARACTER_FIELDS, 'character controller mass', (v) => (cc.mass = v)), { step: 1, min: 0.01 });
    const layer = numberRow('Layer', () => cc.layer, this.undoable(cc, CHARACTER_FIELDS, 'character controller layer', (v) => (cc.layer = Math.round(v))), { step: 1, min: 0, max: LAYER_COUNT - 1, precision: 0 });
    s.body.append(center.row, radius.row, height.row, step.row, slope.row, snap.row, skin.row, push.row, mass.row, layer.row, this.layerMaskRow(cc));
    this.add(center.bindings, radius.binding, height.binding, step.binding, slope.binding, snap.binding, skin.binding, push.binding, mass.binding, layer.binding);
    const hint = obj.rigidBody
      ? 'This object also has a rigid body: the two will fight. A character uses only the controller.'
      : 'Scripts move it with move(delta) (it slides along walls, climbs steps and slopes) and read isGrounded.';
    s.body.append(el('p', { class: 'hint', text: hint }));
    return s.root;
  }

  private buildJoint(obj: GameObject, j: Joint): HTMLElement {
    const ed = this.editor;
    const s = section('Joint', button('✕', () => ed.setJoint(obj, false), 'btn btn-small'));
    const type = selectRow('Type', [...JOINT_TYPES], () => j.type, this.undoable(j, JOINT_FIELDS, 'joint type', (v) => {
      j.type = v as JointType;
      this.refresh();
    }));
    // Connected to: a path, picked from the objects with rigid bodies (or typed).
    const paths: string[] = [];
    ed.scene.traverse((o) => {
      if (o === obj || !o.rigidBody) return;
      const p = relativePath(obj, o);
      if (p) paths.push(p);
    });
    const listId = `joint-targets-${++jointListId}`;
    const target = el('input', { class: 'text', type: 'text', list: listId, placeholder: 'the world', spellcheck: 'false' });
    target.addEventListener('change', this.undoable(j, JOINT_FIELDS, 'joint connected to', () => {
      j.target = target.value.trim();
      this.refresh();
    }));
    this.add({ sync: () => document.activeElement !== target && target.value !== j.target && (target.value = j.target) });
    const connected = row('Connected to', target, el('datalist', { id: listId }, paths.map((p) => el('option', { value: p }))));
    s.body.append(type.row, connected);
    this.add(type.binding);
    const status = !obj.rigidBody
      ? 'Needs a rigid body on this object.'
      : !j.target
        ? 'Holds it to a fixed point in the world.'
        : !resolvePath(obj, j.target)
          ? `No object at "${j.target}".`
          : !resolvePath(obj, j.target)!.rigidBody
            ? `${resolvePath(obj, j.target)!.name} needs a rigid body.`
            : '';
    if (status) s.body.append(el('p', { class: 'hint', text: status }));

    const anchor = vec3Row('Anchor', () => j.anchor, this.undoable(j, JOINT_FIELDS, 'joint anchor', (v) => (j.anchor = v)), { step: 0.05 });
    s.body.append(anchor.row);
    this.add(anchor.bindings);
    if (j.type === 'hinge' || j.type === 'slider') {
      const axis = vec3Row('Axis', () => j.axis, this.undoable(j, JOINT_FIELDS, 'joint axis', (v) => (j.axis = v)), { step: 0.1 });
      const limits = checkboxRow('Limits', () => j.useLimits, this.undoable(j, JOINT_FIELDS, 'joint limits', (v) => {
        j.useLimits = v;
        this.refresh();
      }));
      s.body.append(axis.row, limits.row);
      this.add(axis.bindings, limits.binding);
      const unit = j.type === 'hinge' ? '°' : '';
      if (j.useLimits) {
        const min = numberRow(`Min${unit}`, () => j.limitMin, this.undoable(j, JOINT_FIELDS, `joint ${String(`Min${unit}`).toLowerCase()}`, (v) => (j.limitMin = v)), { step: j.type === 'hinge' ? 5 : 0.1 });
        const max = numberRow(`Max${unit}`, () => j.limitMax, this.undoable(j, JOINT_FIELDS, `joint ${String(`Max${unit}`).toLowerCase()}`, (v) => (j.limitMax = v)), { step: j.type === 'hinge' ? 5 : 0.1 });
        s.body.append(min.row, max.row);
        this.add(min.binding, max.binding);
      }
      const speed = numberRow(j.type === 'hinge' ? 'Motor speed °/s' : 'Motor speed', () => j.motorSpeed, this.undoable(j, JOINT_FIELDS, `joint ${String(j.type === 'hinge' ? 'Motor speed °/s' : 'Motor speed').toLowerCase()}`, (v) => (j.motorSpeed = v)), { step: j.type === 'hinge' ? 10 : 0.1 });
      const force = numberRow('Motor force', () => j.motorForce, this.undoable(j, JOINT_FIELDS, 'joint motor force', (v) => (j.motorForce = v)), { step: 1, min: 0 });
      force.row.title = 'The most force (torque for a hinge) the motor uses; 0 turns it off';
      s.body.append(speed.row, force.row);
      this.add(speed.binding, force.binding);
    }
    if (j.type === 'spring') {
      const distance = numberRow('Distance', () => j.distance, this.undoable(j, JOINT_FIELDS, 'joint distance', (v) => (j.distance = v)), { step: 0.1, min: 0 });
      const stiffness = numberRow('Stiffness', () => j.stiffness, this.undoable(j, JOINT_FIELDS, 'joint stiffness', (v) => (j.stiffness = v)), { step: 1, min: 0 });
      const damping = numberRow('Damping', () => j.damping, this.undoable(j, JOINT_FIELDS, 'joint damping', (v) => (j.damping = v)), { step: 0.1, min: 0 });
      s.body.append(distance.row, stiffness.row, damping.row);
      this.add(distance.binding, stiffness.binding, damping.binding);
    }
    if (j.target) {
      const collide = checkboxRow('Collide connected', () => j.collideConnected, this.undoable(j, JOINT_FIELDS, 'joint collide connected', (v) => (j.collideConnected = v)));
      s.body.append(collide.row);
      this.add(collide.binding);
    }
    const hints: Record<JointType, string> = {
      fixed: 'Welds the two together as they are placed.',
      hinge: 'Turns about the axis through the anchor, like a door or a wheel.',
      ball: 'Turns any way about the anchor, like a pendulum.',
      slider: 'Moves along the axis without turning. The connected body must start turned the same way.',
      spring: "Pulls the anchor toward where the connected body's anchor point was, until they're Distance apart.",
    };
    s.body.append(el('p', { class: 'hint', text: hints[j.type] }));
    return s.root;
  }

  private buildRigidBody(obj: GameObject): HTMLElement {
    const ed = this.editor;
    const rb = obj.rigidBody;
    const s = section(
      'Rigid Body',
      rb ? button('✕', () => ed.removeRigidBody(obj), 'btn btn-small') : button('Add', () => ed.addRigidBody(obj), 'btn btn-small add-rigidbody'),
    );
    if (!rb) {
      s.body.append(el('p', { class: 'hint', text: 'No rigid body. Add one to collide and (if dynamic) fall in Play mode.' }));
      return s.root;
    }
    const type = selectRow('Type', [...BODY_TYPES], () => rb.type, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body type', (v) => {
      rb.type = v as BodyType;
      this.refresh();
    }));
    const shape = selectRow('Collider', [...COLLIDER_SHAPES], () => rb.shape, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body collider', (v) => {
      // A new shape starts out fitted to the mesh, like a new body.
      rb.shape = v as ColliderShape;
      fitCollider(rb, obj.mesh);
      this.refresh();
    }));
    s.body.append(type.row, shape.row);
    this.add(type.binding, shape.binding);
    if (MESH_SHAPES.includes(rb.shape)) {
      const text = !obj.mesh
        ? 'No mesh to take the shape from: a unit box stands in.'
        : rb.shape === 'convex'
          ? "The mesh's convex hull: the tightest shape without dents around it. Fast, and fine for moving bodies."
          : rb.type === 'dynamic'
            ? 'Moving bodies use the convex hull instead: a triangle mesh has no inside. Make it static or kinematic for exact triangles.'
            : "The mesh's triangles, exactly: for level geometry. Things collide with its surface from either side.";
      s.body.append(el('p', { class: 'hint', text }));
    } else {
      const fit = row('', button('Fit to mesh', () => fitCollider(rb, obj.mesh), 'btn btn-small'));
      const center = vec3Row('Center', () => rb.center, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body center', (v) => (rb.center = v)), { step: 0.05 });
      s.body.append(center.row);
      this.add(center.bindings);
      if (rb.shape === 'box') {
        const size = vec3Row('Size', () => vec3.scale(rb.halfExtents, 2), this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body size', (v) => (rb.halfExtents = vec3.max(vec3.scale(v, 0.5), [1e-3, 1e-3, 1e-3]))), { step: 0.05 });
        s.body.append(size.row);
        this.add(size.bindings);
      } else {
        const radius = numberRow('Radius', () => rb.radius, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body radius', (v) => (rb.radius = v)), { step: 0.05, min: 1e-3 });
        s.body.append(radius.row);
        this.add(radius.binding);
      }
      if (rb.shape === 'capsule') {
        const height = numberRow('Height', () => rb.height, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body height', (v) => (rb.height = v)), { step: 0.05, min: 1e-3 });
        s.body.append(height.row);
        this.add(height.binding);
      }
      s.body.append(fit);
    }

    const friction = sliderRow('Friction', () => rb.friction, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body friction', (v) => (rb.friction = v)), 0, 1);
    const restitution = sliderRow('Bounciness', () => rb.restitution, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body bounciness', (v) => (rb.restitution = v)), 0, 1);
    s.body.append(friction.row, restitution.row);
    this.add(friction.binding, restitution.binding);
    const trigger = checkboxRow('Trigger', () => rb.isTrigger, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body trigger', (v) => (rb.isTrigger = v)));
    trigger.row.title = "Reports what enters and leaves it (onTriggerEnter / onTriggerExit) and doesn't push anything";
    const layer = numberRow('Layer', () => rb.layer, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body layer', (v) => (rb.layer = Math.round(v))), { step: 1, min: 0, max: LAYER_COUNT - 1, precision: 0 });
    s.body.append(trigger.row, layer.row, this.layerMaskRow(rb));
    this.add(trigger.binding, layer.binding);

    if (rb.type === 'dynamic') {
      const mass = numberRow('Mass', () => rb.mass, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body mass', (v) => (rb.mass = v)), { step: 0.1, min: 0.01, max: 1e6 });
      const gravity = checkboxRow('Use gravity', () => rb.useGravity, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body use gravity', (v) => (rb.useGravity = v)));
      const linDamp = numberRow('Linear damping', () => rb.linearDamping, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body linear damping', (v) => (rb.linearDamping = v)), { step: 0.01, min: 0, max: 100 });
      const angDamp = numberRow('Angular damping', () => rb.angularDamping, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body angular damping', (v) => (rb.angularDamping = v)), { step: 0.01, min: 0, max: 100 });
      const ccd = checkboxRow('Continuous (CCD)', () => rb.ccd, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body continuous (ccd)', (v) => (rb.ccd = v)));
      ccd.row.title = 'Sweeps its motion each step so it never passes through thin colliders: for small, fast bodies';
      const vel = vec3Row('Velocity', () => rb.velocity, this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body velocity', (v) => {
        rb.velocity = v;
        rb.wake();
      }), { step: 0.1 });
      const angVel = vec3Row('Spin °/s', () => vec3.scale(rb.angularVelocity, RAD2DEG), this.undoable(rb, RIGID_BODY_FIELDS, 'rigid body spin °/s', (v) => {
        rb.angularVelocity = vec3.scale(v, DEG2RAD);
        rb.wake();
      }), { step: 5, precision: 1 });
      s.body.append(mass.row, gravity.row, linDamp.row, angDamp.row, ccd.row, vel.row, angVel.row);
      this.add(mass.binding, gravity.binding, linDamp.binding, angDamp.binding, ccd.binding, vel.bindings, angVel.bindings);
      const state = el('p', { class: 'hint' });
      this.add({
        sync: () => {
          const text = ed.engine.playing ? (rb.sleeping ? 'Sleeping (at rest).' : 'Simulating.') : 'Velocities set here are the initial velocities for Play.';
          if (state.textContent !== text) state.textContent = text;
        },
      });
      s.body.append(state);
    } else {
      s.body.append(el('p', {
        class: 'hint',
        text: rb.type === 'static' ? 'Static bodies never move but block dynamic ones.' : 'Kinematic bodies follow their transform (move them with behaviours) and push dynamic bodies.',
      }));
    }
    return s.root;
  }
}

function quatEquals(a: readonly number[], b: readonly number[]): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function formatBytes(n: number): string {
  return n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(0)} KB` : `${n} B`;
}
