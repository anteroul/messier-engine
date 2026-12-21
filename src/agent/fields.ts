import { Animator, ANIMATOR_FIELDS } from '../engine/animator';
import { AudioClip } from '../engine/audioClip';
import { AUDIO_SOURCE_FIELDS, AudioSource } from '../engine/audioSource';
import { CAMERA_FIELDS, CameraComponent, PROJECTIONS } from '../engine/camera';
import { CHARACTER_FIELDS, CharacterController } from '../engine/characterController';
import { TEXT_ALIGNS, TEXT_BASELINES } from '../engine/font';
import { JOINT_FIELDS, JOINT_TYPES, Joint } from '../engine/joint';
import { Light, LIGHT_FIELDS, LIGHT_TYPE_INDEX, type LightType } from '../engine/light';
import { BLEND_MODES, Material, MATERIAL_FIELDS, TEXTURE_SLOTS } from '../engine/material';
import { vec3 } from '../engine/math';
import { BODY_TYPES, COLLIDER_SHAPES, fitCollider, isFlatMesh, LAYER_COUNT, RigidBody, RIGID_BODY_FIELDS, type BodyType } from '../engine/physics';
import { ANTIALIASING_MODES } from '../engine/postProcessing';
import type { GameObject } from '../engine/scene';
import { SFX_PRESETS } from '../engine/sfx';
import {
  ANCHORS_2D, FILL_ORIGINS, Image2D, IMAGE2D_FIELDS, Shape2D, SHAPE2D_FIELDS, SHAPE_KINDS_2D, SPACES_2D, Text2D, TEXT2D_FIELDS,
} from '../engine/shapes2d';
import { SKY_MODES } from '../engine/sky';
import { WATER_FIELDS, WaterVolume } from '../engine/water';
import { LOD_GROUP_FIELDS, LODGroup } from '../engine/lodGroup';
import { FOLIAGE_FIELDS, Foliage } from '../engine/foliage';
import { TERRAIN_FIELDS, Terrain } from '../engine/terrain';
import { MAX_PARTICLES, PARTICLE_BLENDS, PARTICLE_FIELDS, PARTICLE_SHAPES, PARTICLE_SPACES, ParticleSystem } from '../engine/particles';
import { STREAMER_FIELDS, SceneStreamer } from '../engine/streaming';
import {
  NAV_AGENT_FIELDS, NAV_GEOMETRIES, NAV_INCLUDES, NAV_OBSTACLE_FIELDS, NAV_OBSTACLE_SHAPES, NAV_SURFACE_FIELDS, NavMeshAgent, NavMeshObstacle, NavMeshSurface,
} from '../engine/navigation';
import {
  BUTTON_FIELDS, Button, DROPDOWN_FIELDS, Dropdown, LAYOUT2D_FIELDS, LAYOUT_ALIGNS, LAYOUT_DIRECTIONS, Layout2D, PROGRESS_FIELDS, ProgressBar,
  SLIDER_FIELDS, STICK_FIELDS, Slider, TEXT_FIELD_FIELDS, TextField, TOGGLE_FIELDS, Toggle, VirtualStick,
} from '../engine/gameUI';
import { MASK2D_FIELDS, Mask2D } from '../engine/mask2d';
import { array, boolean, integer, number, string, tuple, type Schema } from './schema';

// What agents may set on each built-in component: the fields a scene saves (the engine's *_FIELDS lists, which
// tests/unit/agent.test.ts holds these to), with a type and a description each. Tool schemas are generated from
// these, so a model can only name fields that exist and give them values of the right shape.

export type FieldKind =
  | 'number'
  | 'integer'
  | 'boolean'
  | 'string'
  | 'enum'
  | 'vec3'
  /** Linear RGB (materials, lights, ambient, sky): values above 1 are allowed where it says so. */
  | 'color3'
  /** RGBA, 0–1. */
  | 'color4'
  /** A list of numbers of any length. */
  | 'numbers'
  /** A list of strings of any length. */
  | 'strings'
  /** Two numbers, the least and the most: a random value between them. */
  | 'range'
  /** An image asset: its path under assets/, name or id; '' removes it. */
  | 'texture'
  /** An imported sound asset or a synthesizer preset name. */
  | 'sound';

export interface FieldSpec {
  key: string;
  kind: FieldKind;
  description: string;
  values?: readonly string[];
  min?: number;
  max?: number;
  /** Not in the engine's saved-field list (saved separately, as a ref or a variable-length list). */
  extra?: boolean;
}

export interface ComponentSpec {
  /** The key saved scenes use for it (`light`, `rigidBody`…), also how tools name it. */
  key: string;
  /** The tool that adds and edits it. */
  tool: string;
  title: string;
  description: string;
  fields: FieldSpec[];
  /** The engine's list of the fields a scene saves; `fields` (without extras) must match it. */
  saved: readonly string[];
  /** The component (for `material`: the material) on `obj`, or null. */
  get(obj: GameObject): object | null;
  /** A new one for `obj`, fitted to its mesh where that matters; `values` are the fields about to be set. */
  create(obj: GameObject, values: Record<string, unknown>): object;
}

const f = (key: string, kind: FieldKind, description: string, extra: Partial<FieldSpec> = {}): FieldSpec => ({ key, kind, description, ...extra });
const unit = { min: 0, max: 1 };
const LAYER_HELP =
  "The project's 2D layer it draws in (get_2d_layers; 'Default' to start): higher layers draw on top, in the same space. A name that isn't one draws as Default";
const positive = { min: 0 };
const IMAGE_BORDER_HELP = 'Nine-slice borders of its images in image pixels (left, bottom, right, top): corners keep their size, edges stretch; [0, 0, 0, 0] stretches them whole';
const widgetImage = (key: string, what: string) =>
  f(key, 'texture', `An image asset (path, name or id) drawn as ${what}; '' for the drawn shape. Set its color to white to show the image as it is`, { extra: true });

const TEXTURE_HELP: Record<(typeof TEXTURE_SLOTS)[number], string> = {
  baseColorTexture: "Image multiplying the base color: an image asset's path under assets/, name or id ('' removes it)",
  normalTexture: "Tangent-space normal map image ('' removes it)",
  metallicRoughnessTexture: "Image whose G is roughness and B metallic ('' removes it)",
  occlusionTexture: "Ambient occlusion image (R channel) ('' removes it)",
  emissiveTexture: "Image multiplying the emissive color ('' removes it)",
};

const MASK = 'Bit mask of the collision layers it collides with (bit n = layer n; 65535 = all)';

export const COMPONENTS: readonly ComponentSpec[] = [
  {
    key: 'material',
    tool: 'set_material',
    title: 'Material',
    description:
      "The object's PBR material (metallic-roughness, glTF-like). Colors are linear. Drawn only on objects with a mesh. " +
      'Edits change the material in place: objects sharing it (parts of one imported model) change with it.',
    saved: MATERIAL_FIELDS,
    fields: [
      f('name', 'string', 'Material name'),
      f('baseColor', 'color4', 'Albedo RGBA, linear 0–1; alpha is the opacity when blend is alpha or additive', unit),
      f('metallic', 'number', '0 = dielectric, 1 = metal', unit),
      f('roughness', 'number', '0 = mirror-smooth, 1 = fully rough', unit),
      f('emissive', 'color3', 'Emitted light color (linear, may exceed 1), times emissiveStrength', positive),
      f('emissiveStrength', 'number', 'Multiplies emissive', positive),
      f('normalScale', 'number', "Strength of the normal map's X and Y"),
      f('occlusionStrength', 'number', 'How much the occlusion map darkens ambient light', unit),
      f('alphaCutoff', 'number', 'Opaque materials: pixels with alpha below this are cut out (0 = off)', unit),
      f('doubleSided', 'boolean', 'Draw back faces too'),
      f('unlit', 'boolean', 'Skip lighting: shows base color + emissive as is'),
      f('blend', 'enum', 'opaque; alpha mixes by the base color alpha (glass); additive adds light (fire, beams)', { values: BLEND_MODES }),
      ...TEXTURE_SLOTS.map((slot) => f(slot, 'texture', TEXTURE_HELP[slot], { extra: true })),
    ],
    get: (o) => o.material,
    create: (o) => new Material(`${o.name} material`, { baseColor: [0.8, 0.8, 0.8, 1], roughness: 0.5 }),
  },
  {
    key: 'light',
    tool: 'set_light',
    title: 'Light',
    description:
      'A light. It shines along the object\'s local -Z axis (aim it with set_transform lookAt). Directional lights light everything ' +
      'from a direction (sun); point lights shine in all directions within range; spot lights shine in a cone.',
    saved: LIGHT_FIELDS,
    fields: [
      f('type', 'enum', 'directional, point or spot', { values: Object.keys(LIGHT_TYPE_INDEX) }),
      f('color', 'color3', 'Light color, linear RGB', positive),
      f('intensity', 'number', 'Brightness (directional: about 3 for daylight; point/spot: about 10–50)', positive),
      f('range', 'number', 'Point/spot: distance where the light fades to zero', { min: 0.001 }),
      f('innerAngle', 'number', 'Spot: full-intensity cone half-angle in degrees', { min: 0, max: 90 }),
      f('outerAngle', 'number', 'Spot: cut-off cone half-angle in degrees', { min: 0, max: 90 }),
      f('castShadows', 'boolean', 'Renders shadows (directional: the first one only; point/spot: while the shadow budget lasts)'),
    ],
    get: (o) => o.light,
    create: (_o, v) => {
      const type = (typeof v.type === 'string' && v.type in LIGHT_TYPE_INDEX ? v.type : 'point') as LightType;
      const light = new Light(type);
      if (type === 'spot') light.range = 15;
      return light;
    },
  },
  {
    key: 'camera',
    tool: 'set_camera',
    title: 'Camera',
    description:
      "A camera looking along the object's local -Z axis with +Y up. The game renders through the active camera with the highest priority.",
    saved: CAMERA_FIELDS,
    fields: [
      f('projection', 'enum', 'perspective or orthographic', { values: PROJECTIONS }),
      f('fovDeg', 'number', 'Perspective: vertical field of view in degrees', { min: 1, max: 179 }),
      f('orthoSize', 'number', 'Orthographic: half the visible height in world units', { min: 0.0001 }),
      f('near', 'number', 'Near clip distance', { min: 0.0001 }),
      f('far', 'number', 'Far clip distance', { min: 0.001 }),
      f('priority', 'number', 'The visible camera with the highest priority is the one the game renders through'),
    ],
    get: (o) => o.camera,
    create: () => new CameraComponent(),
  },
  {
    key: 'rigidBody',
    tool: 'set_rigid_body',
    title: 'Rigid Body',
    description:
      'Physics body (simulated in Play). dynamic bodies fall and collide, static ones never move, kinematic ones are moved by scripts. ' +
      "A new body's collider is fitted to the object's mesh. Collider sizes are in the object's local space.",
    saved: RIGID_BODY_FIELDS,
    fields: [
      f('type', 'enum', 'dynamic, static or kinematic', { values: BODY_TYPES }),
      f('shape', 'enum', "Collider: box, sphere, capsule, or the mesh's convex hull or triangles", { values: COLLIDER_SHAPES }),
      f('center', 'vec3', 'Collider center in local space'),
      f('halfExtents', 'vec3', 'Box half sizes in local space', positive),
      f('radius', 'number', 'Sphere or capsule radius', positive),
      f('height', 'number', 'Capsule height along local Y, caps included', positive),
      f('isTrigger', 'boolean', "A trigger doesn't collide: it reports overlaps to scripts (onTriggerEnter/Exit)"),
      f('layer', 'integer', 'Collision layer', { min: 0, max: LAYER_COUNT - 1 }),
      f('collidesWith', 'integer', MASK, { min: 0, max: 2 ** LAYER_COUNT - 1 }),
      f('mass', 'number', 'kg (dynamic bodies)', { min: 0.0001 }),
      f('friction', 'number', 'Friction coefficient', positive),
      f('restitution', 'number', 'Bounciness', unit),
      f('linearDamping', 'number', 'Slows movement', positive),
      f('angularDamping', 'number', 'Slows spinning', positive),
      f('useGravity', 'boolean', 'Falls with the scene gravity'),
      f('velocity', 'vec3', 'Initial world velocity in m/s'),
      f('angularVelocity', 'vec3', 'Initial world angular velocity in rad/s'),
      f('ccd', 'boolean', 'Continuous collision detection, for small fast bodies'),
    ],
    get: (o) => o.rigidBody,
    create: (o, v) => {
      const rb = new RigidBody((BODY_TYPES.includes(v.type as BodyType) ? v.type : isFlatMesh(o.mesh) ? 'static' : 'dynamic') as BodyType);
      fitCollider(rb, o.mesh);
      if (o.mesh?.name === 'Sphere') rb.shape = 'sphere';
      return rb;
    },
  },
  {
    key: 'joint',
    tool: 'set_joint',
    title: 'Joint',
    description:
      "Connects this object's rigid body to another body (target, a path from this object such as '..' or '../Frame') or to the world (''). " +
      'Needs a rigid body on this object (and on the target).',
    saved: JOINT_FIELDS,
    fields: [
      f('type', 'enum', 'fixed welds; hinge turns about axis; ball turns any way; slider moves along axis; spring pulls toward distance', { values: JOINT_TYPES }),
      f('target', 'string', "Path from this object to the connected object, '' for the world"),
      f('anchor', 'vec3', 'Joint position in local space'),
      f('axis', 'vec3', 'Hinge or slider axis in local space'),
      f('useLimits', 'boolean', 'Limit the hinge angle or slider travel'),
      f('limitMin', 'number', 'Lower limit (degrees for hinges, units for sliders)'),
      f('limitMax', 'number', 'Upper limit'),
      f('motorSpeed', 'number', 'Hinge/slider motor target speed (degrees or units per second)'),
      f('motorForce', 'number', 'Most force the motor uses; 0 turns it off', positive),
      f('distance', 'number', 'Spring rest length', positive),
      f('stiffness', 'number', 'Spring stiffness', positive),
      f('damping', 'number', 'Spring damping', positive),
      f('collideConnected', 'boolean', 'Whether the two connected bodies still collide'),
    ],
    get: (o) => o.getComponent(Joint),
    create: (o) => new Joint('hinge', { target: o.parent?.rigidBody ? '..' : '' }),
  },
  {
    key: 'characterController',
    tool: 'set_character_controller',
    title: 'Character Controller',
    description:
      'Moves the object as an upright capsule when a script calls move(): it slides along walls, climbs steps and slopes. A new one is fitted ' +
      "around the object's mesh.",
    saved: CHARACTER_FIELDS,
    fields: [
      f('center', 'vec3', "Capsule center from the object's position"),
      f('radius', 'number', 'Capsule radius', { min: 0.001 }),
      f('height', 'number', 'Capsule height, caps included', { min: 0.001 }),
      f('stepHeight', 'number', 'Tallest step it walks up', positive),
      f('slopeLimit', 'number', 'Steepest slope it walks up, degrees', { min: 0, max: 90 }),
      f('snapToGround', 'number', 'How far down it sticks to the ground when moving', positive),
      f('skinWidth', 'number', 'Gap it keeps from what it touches', positive),
      f('pushBodies', 'boolean', 'Pushes dynamic bodies it walks into'),
      f('mass', 'number', 'Mass for pushing, kg', { min: 0.0001 }),
      f('layer', 'integer', 'Collision layer', { min: 0, max: LAYER_COUNT - 1 }),
      f('collidesWith', 'integer', MASK, { min: 0, max: 2 ** LAYER_COUNT - 1 }),
    ],
    get: (o) => o.getComponent(CharacterController),
    create: (o) => {
      const cc = new CharacterController();
      const mesh = o.mesh;
      if (mesh) {
        const size = vec3.sub(mesh.boundsMax, mesh.boundsMin);
        cc.radius = Math.max(0.05, Math.max(size[0], size[2]) / 2);
        cc.height = Math.max(cc.radius * 2, size[1]);
        cc.center = vec3.lerp(mesh.boundsMin, mesh.boundsMax, 0.5);
      }
      return cc;
    },
  },
  {
    key: 'lodGroup',
    tool: 'set_lod_group',
    title: 'LOD Group',
    description:
      "Hand-made levels of detail: the object's children are its levels, the first the most detailed, and only one is drawn, " +
      'by the group\'s size on screen (its bounding sphere\'s radius over its distance, times cot(fov / 2): about the share of half the ' +
      'screen height it covers).',
    saved: LOD_GROUP_FIELDS,
    fields: [
      f('levels', 'numbers', 'Per level (child, in order): the screen size down to which it is drawn, largest first, e.g. [0.25, 0.1, 0.03]'),
      f('cull', 'boolean', 'Below the last level\'s size draw nothing (true) or keep the last level (false)'),
    ],
    get: (o) => o.getComponent(LODGroup),
    create: () => new LODGroup(),
  },
  {
    key: 'waterVolume',
    tool: 'set_water_volume',
    title: 'Water Volume',
    description: "A box of water in the object's local space: dynamic bodies inside float and are slowed. A new one fills the object's mesh bounds.",
    saved: WATER_FIELDS,
    fields: [
      f('center', 'vec3', 'Box center in local space'),
      f('halfExtents', 'vec3', 'Box half sizes in local space (the top is the surface)', positive),
      f('density', 'number', 'Mass per cubic unit; a body floats when lighter than density × its volume', positive),
      f('linearDrag', 'number', 'How fast moving through it slows a body', positive),
      f('angularDrag', 'number', 'How fast spinning slows', positive),
      f('flow', 'vec3', 'The current (velocity bodies are pulled toward)'),
    ],
    get: (o) => o.getComponent(WaterVolume),
    create: (o) => {
      const water = new WaterVolume();
      const mesh = o.mesh;
      if (mesh) {
        water.center = vec3.lerp(mesh.boundsMin, mesh.boundsMax, 0.5);
        water.halfExtents = vec3.max(vec3.scale(vec3.sub(mesh.boundsMax, mesh.boundsMin), 0.5), [0.05, 0.05, 0.05]);
      }
      return water;
    },
  },
  {
    key: 'terrain',
    tool: 'set_terrain',
    title: 'Terrain',
    description:
      "A heightfield ground: its heights are a .terrain asset, spread over size × size meters centered on the object, colored by the object's " +
      "material. A static rigid body with shape 'terrain' makes it solid; Foliage on it (or a parent) scatters over it.",
    saved: TERRAIN_FIELDS,
    fields: [
      f('size', 'number', 'Width and depth in meters, centered on the object', positive),
      f('textureScale', 'number', 'Meters per repeat of the material\'s textures', positive),
    ],
    get: (o) => o.getComponent(Terrain),
    create: () => new Terrain(),
  },
  {
    key: 'foliage',
    tool: 'set_foliage',
    title: 'Foliage',
    description:
      "Scatters copies of the source object's mesh and material (source, a path from this object, often an inactive child) over the meshes " +
      'of this object and everything under it: density per square meter, seeded, on slopes and heights in range. The copies are drawn ' +
      "and culled on the GPU (not objects); the mesh's origin sits on the surface.",
    saved: FOLIAGE_FIELDS,
    fields: [
      f('source', 'string', 'Path from this object to the object whose mesh and material are scattered'),
      f('density', 'number', 'Copies per square meter of surface', positive),
      f('seed', 'number', 'Seed of the scatter: another seed, other places'),
      f('scaleMin', 'number', 'Smallest random scale', positive),
      f('scaleMax', 'number', 'Largest random scale', positive),
      f('alignToNormal', 'number', '0 stands copies upright, 1 leans them with the surface', { min: 0, max: 1 }),
      f('maxSlope', 'number', 'Steeper surface (degrees from level) stays bare', { min: 0, max: 90 }),
      f('minHeight', 'number', 'Lowest world height copies stand at'),
      f('maxHeight', 'number', 'Highest world height copies stand at'),
      f('fadeStart', 'number', 'Distance from the camera where copies start thinning out', positive),
      f('fadeEnd', 'number', 'Distance past which none are drawn', positive),
      f('castShadows', 'boolean', 'Whether the copies cast shadows (the sun\'s cascades and shadow-casting point and spot lights)'),
      f('windStrength', 'number', 'How far the wind sways a point 1 m above the mesh origin, in meters (0: still)', positive),
      f('windSpeed', 'number', 'Sways per second', positive),
      f('windDirection', 'number', 'Degrees about the vertical: 0 blows toward +X, 90 toward -Z'),
      f('lodSource', 'string', "Path to an object with a simpler mesh drawn instead past lodDistance ('' for none)"),
      f('lodDistance', 'number', 'Distance from the camera past which copies draw the LOD mesh', positive),
      f('mask', 'string', "Where copies grow, painted in the editor's Foliage inspector (encoded); '' grows them everywhere"),
      f('maskArea', 'numbers', 'The mask\'s world rectangle: min x, min z, max x, max z'),
    ],
    get: (o) => o.getComponent(Foliage),
    create: () => new Foliage(),
  },
  {
    key: 'particles',
    tool: 'set_particles',
    title: 'Particle System',
    description:
      'Emits particles from the object: camera-facing sprites, simulated on the GPU (visual only), that fly out, fall, slow, swirl, ' +
      "grow or shrink and fade from their color to endColor. Shapes emit around the object's local +Y. In Play it starts by itself " +
      '(playOnStart); scripts call play(), stop(), emit(count), clear(). Fire: cone, additive, gravity -0.1, orange fading to red; ' +
      'smoke: alpha blend, grey, gravity -0.05, endSize 3; sparks: stretch 0.05, gravity 1; an explosion: rate 0, burst 100, ' +
      'looping false, shape sphere.',
    saved: PARTICLE_FIELDS,
    fields: [
      f('playOnStart', 'boolean', 'Starts emitting when it becomes live in a running scene'),
      f('looping', 'boolean', 'Starts over after duration; otherwise it stops emitting (the particles live on)'),
      f('duration', 'number', 'Seconds a cycle lasts', { min: 0.05 }),
      f('rate', 'number', 'Particles emitted per second', positive),
      f('burst', 'integer', 'Particles emitted at once when a cycle starts', positive),
      f('maxParticles', 'integer', 'The most alive at once (new ones replace the oldest past it)', { min: 1, max: MAX_PARTICLES }),
      f('lifetime', 'range', 'Seconds a particle lives: [min, max]', { min: 0.01 }),
      f('speed', 'range', 'Start speed in m/s: [min, max]'),
      f('size', 'range', 'Start size in meters: [min, max]', positive),
      f('endSize', 'number', 'Size at the end of a life, times the start size (0 shrinks away, 3 billows)', positive),
      f('rotation', 'range', 'Start rotation in degrees: [min, max]'),
      f('spin', 'range', 'Spin in degrees per second: [min, max]'),
      f('color', 'color4', 'Start color RGBA, linear 0–1: random between color and color2', unit),
      f('color2', 'color4', 'The other end of the start color range', unit),
      f('endColor', 'color4', 'The color particles fade to by the end of their life (alpha 0 fades out)', unit),
      f('intensity', 'number', 'Brightness: above 1 glows with bloom', positive),
      f('gravity', 'number', "Times the scene's gravity: 1 falls, a little below 0 rises"),
      f('drag', 'number', 'How fast particles slow down, per second', positive),
      f('noise', 'number', 'Turbulence: how hard swirls push particles (m/s²)', positive),
      f('noiseScale', 'number', 'Size of the swirls in meters', { min: 0.01 }),
      f('shape', 'enum', 'point: every way; sphere and hemisphere: from inside, outward; cone: from a disc of radius, within angle of +Y; box: from inside, up +Y', {
        values: PARTICLE_SHAPES,
      }),
      f('radius', 'number', 'Sphere, hemisphere and cone: the radius particles start within', positive),
      f('angle', 'number', 'Cone: how far directions spread from +Y, in degrees', { min: 0, max: 180 }),
      f('box', 'vec3', 'Box: its size', positive),
      f('stretch', 'number', 'Stretches particles along their motion by this many seconds of travel (sparks, rain); 0 keeps them round', positive),
      f('blend', 'enum', 'additive adds light (fire, sparks, magic); alpha covers what is behind (smoke, dust)', { values: PARTICLE_BLENDS }),
      f('space', 'enum', 'world: particles stay where they were emitted (trails, smoke); local: they move with the object', { values: PARTICLE_SPACES }),
      f('texture', 'texture', "An image asset each particle is drawn with, times its color; '' for soft round dots", { extra: true }),
    ],
    get: (o) => o.getComponent(ParticleSystem),
    create: () => new ParticleSystem(),
  },
  {
    key: 'shape2d',
    tool: 'set_shape2d',
    title: 'Shape 2D',
    description:
      "A flat 2D shape centered on the object. world space: on the object's local XY plane facing +Z, in meters. screen space: a HUD element " +
      'in CSS pixels from the anchor, +Y up (the object position is the offset). Colors are display-space RGBA 0–1.',
    saved: SHAPE2D_FIELDS,
    fields: [
      f('space', 'enum', 'world or screen', { values: SPACES_2D }),
      f('anchor', 'enum', 'Screen space: the viewport point the position is measured from', { values: ANCHORS_2D }),
      f('layer', 'string', LAYER_HELP),
      f('order', 'number', 'Draw order within its layer: higher draws on top'),
      f('shape', 'enum', 'rectangle, ellipse, polygon (regular, sides) or path (through points)', { values: SHAPE_KINDS_2D }),
      f('width', 'number', 'Width in local units', positive),
      f('height', 'number', 'Height in local units', positive),
      f('cornerRadius', 'number', 'Rectangle corner radius', positive),
      f('sides', 'integer', 'Polygon side count', { min: 3, max: 256 }),
      f('closed', 'boolean', 'Path: joins the last point to the first'),
      f('filled', 'boolean', 'Fills the shape'),
      f('fillColor', 'color4', 'Fill RGBA, display space', unit),
      f('strokeWidth', 'number', 'Outline width; 0 = none', positive),
      f('strokeColor', 'color4', 'Outline RGBA, display space', unit),
      f('points', 'numbers', 'Path: flat list of local x, y coordinates', { extra: true }),
    ],
    get: (o) => o.getComponent(Shape2D),
    create: () => new Shape2D({ fillColor: [0.95, 0.55, 0.25, 1] }),
  },
  {
    key: 'image2d',
    tool: 'set_image2d',
    title: 'Image 2D',
    description:
      "An image on a rectangle centered on the object (a sprite, an icon, a HUD picture). world space: on the object's local XY plane facing +Z, " +
      'in meters. screen space: a HUD element in CSS pixels from the anchor, +Y up. The image is shown as is (display colors, no lighting), ' +
      'times color. Without a texture it is a plain rectangle of color.',
    saved: IMAGE2D_FIELDS,
    fields: [
      f('space', 'enum', 'world or screen', { values: SPACES_2D }),
      f('anchor', 'enum', 'Screen space: the viewport point the position is measured from', { values: ANCHORS_2D }),
      f('layer', 'string', LAYER_HELP),
      f('order', 'number', 'Draw order within its layer: higher draws on top'),
      f('width', 'number', 'Width in local units', positive),
      f('height', 'number', 'Height in local units', positive),
      f('color', 'color4', 'Multiplies the image, RGBA display space (alpha fades it)', unit),
      f('region', 'color4', 'The part of the image shown: x, y, width, height as fractions of it from its top-left corner (a sprite sheet frame); [0, 0, 1, 1] is all of it', unit),
      f('preserveAspect', 'boolean', "Fits the image inside width × height at its own aspect ratio instead of stretching it"),
      f('border', 'color4', 'Nine-slice borders in image pixels (left, bottom, right, top): the corners keep their size and the edges and middle stretch, for panels and frames; [0, 0, 0, 0] stretches the whole image', positive),
      f('borderScale', 'number', 'Local units per image pixel of the border (1 in screen space: a pixel per pixel; about 0.01 in world space)', positive),
      f('flipX', 'boolean', 'Mirrors the image left to right'),
      f('flipY', 'boolean', 'Mirrors the image top to bottom'),
      f('fill', 'number', 'How much of it is shown from fillOrigin, 0–1 (a health or loading bar); 1 shows it all', unit),
      f('fillOrigin', 'enum', 'The side it fills from', { values: FILL_ORIGINS }),
      f('texture', 'texture', "The image asset (path, name or id); '' for a plain rectangle", { extra: true }),
    ],
    get: (o) => o.getComponent(Image2D),
    create: (_o, v) => (v.space === 'screen' ? new Image2D({ space: 'screen', width: 128, height: 128 }) : new Image2D()),
  },
  {
    key: 'text2d',
    tool: 'set_text2d',
    title: 'Text 2D',
    description:
      "Text drawn with a distance-field font. world space: on the object's local XY plane facing +Z, sizes in meters. screen space: HUD text " +
      'in CSS pixels from the anchor, +Y up. Colors are display-space RGBA 0–1.',
    saved: TEXT2D_FIELDS,
    fields: [
      f('space', 'enum', 'world or screen', { values: SPACES_2D }),
      f('anchor', 'enum', 'Screen space: the viewport point the position is measured from', { values: ANCHORS_2D }),
      f('layer', 'string', LAYER_HELP),
      f('order', 'number', 'Draw order within its layer: higher draws on top'),
      f('text', 'string', 'The text (\\n breaks lines)'),
      f('fontSize', 'number', 'Em size in local units (meters in world space, pixels in screen space)', { min: 0.0001 }),
      f('fontFamily', 'string', "CSS font family, e.g. 'sans-serif', 'serif', 'monospace'"),
      f('bold', 'boolean', 'Bold'),
      f('color', 'color4', 'Text RGBA, display space', unit),
      f('align', 'enum', 'Which side of each line is at the origin', { values: TEXT_ALIGNS }),
      f('verticalAlign', 'enum', 'Which side of the block is at the origin', { values: TEXT_BASELINES }),
      f('lineHeight', 'number', 'Line spacing as a multiple of the font size', { min: 0.1 }),
      f('maxWidth', 'number', 'Wraps to this width; 0 = no wrapping', positive),
      f('outlineWidth', 'number', 'Outline width; 0 = none', positive),
      f('outlineColor', 'color4', 'Outline RGBA, display space', unit),
    ],
    get: (o) => o.getComponent(Text2D),
    create: (_o, v) =>
      v.space === 'screen'
        ? new Text2D({ space: 'screen', anchor: 'top-left', text: 'Text', fontSize: 28, align: 'left', verticalAlign: 'top', outlineWidth: 2 })
        : new Text2D({ text: 'Text', fontSize: 0.5 }),
  },
  {
    key: 'button',
    tool: 'set_button',
    title: 'Button',
    description:
      'A UI button with a label (screen space by default: CSS pixels from the anchor, +Y up, scaled by the scene uiHeight and uiWidth). Scripts ' +
      "listen with button.clicked.connect(() => …); with an action it also holds that input action while pressed, so it's an on-screen " +
      'control (input.pressed(action)). Clicks on it are taken from the game. Colors are display-space RGBA 0–1.',
    saved: BUTTON_FIELDS,
    fields: [
      f('space', 'enum', 'screen (UI) or world (on the object\'s XY plane)', { values: SPACES_2D }),
      f('anchor', 'enum', 'Screen space: the viewport point the position is measured from', { values: ANCHORS_2D }),
      f('layer', 'string', LAYER_HELP),
      f('order', 'number', 'Draw order within its layer: higher draws on top (and gets the click)'),
      f('interactable', 'boolean', 'Takes clicks and the focus; off: dimmed and ignored'),
      f('text', 'string', 'The label'),
      f('fontSize', 'number', 'Label size', { min: 1 }),
      f('bold', 'boolean', 'Bold label'),
      f('width', 'number', 'Width', positive),
      f('height', 'number', 'Height', positive),
      f('cornerRadius', 'number', 'Corner radius', positive),
      f('color', 'color4', 'Background RGBA (lightens on hover, darkens pressed)', unit),
      f('textColor', 'color4', 'Label RGBA', unit),
      f('action', 'string', "An input action held while the button is pressed ('' for none), e.g. jump"),
      f('imageBorder', 'color4', IMAGE_BORDER_HELP, positive),
      widgetImage('image', 'the background, times color'),
    ],
    get: (o) => o.getComponent(Button),
    create: () => new Button(),
  },
  {
    key: 'toggle',
    tool: 'set_toggle',
    title: 'Toggle',
    description: 'A UI checkbox with a label: clicking flips checked and fires toggle.changed (with the new value). Screen space by default.',
    saved: TOGGLE_FIELDS,
    fields: [
      f('space', 'enum', 'screen or world', { values: SPACES_2D }),
      f('anchor', 'enum', 'Screen space: the viewport point the position is measured from', { values: ANCHORS_2D }),
      f('layer', 'string', LAYER_HELP),
      f('order', 'number', 'Draw order within its layer'),
      f('interactable', 'boolean', 'Takes clicks and the focus'),
      f('text', 'string', 'The label'),
      f('fontSize', 'number', 'Label size', { min: 1 }),
      f('checked', 'boolean', 'Checked'),
      f('width', 'number', 'Width (box and label)', positive),
      f('height', 'number', 'Height (the box is square)', positive),
      f('color', 'color4', 'Box RGBA', unit),
      f('textColor', 'color4', 'Label RGBA', unit),
      f('checkColor', 'color4', 'Check RGBA', unit),
      f('imageBorder', 'color4', IMAGE_BORDER_HELP, positive),
      widgetImage('image', 'the box, times color'),
      widgetImage('checkImage', 'the check mark, times checkColor'),
    ],
    get: (o) => o.getComponent(Toggle),
    create: () => new Toggle(),
  },
  {
    key: 'slider',
    tool: 'set_slider',
    title: 'Slider',
    description:
      'A UI value between min and max on a bar: dragged, or moved with left/right while focused; fires slider.changed. Not interactable it ' +
      'is a progress or health bar (set value from a script). Screen space by default.',
    saved: SLIDER_FIELDS,
    fields: [
      f('space', 'enum', 'screen or world', { values: SPACES_2D }),
      f('anchor', 'enum', 'Screen space: the viewport point the position is measured from', { values: ANCHORS_2D }),
      f('layer', 'string', LAYER_HELP),
      f('order', 'number', 'Draw order within its layer'),
      f('interactable', 'boolean', 'Dragged by the player; off: a bar without a handle'),
      f('value', 'number', 'The value'),
      f('min', 'number', 'Least value'),
      f('max', 'number', 'Greatest value'),
      f('step', 'number', 'Values snap to multiples of this from min; 0 = any', positive),
      f('width', 'number', 'Width', positive),
      f('height', 'number', 'Height', positive),
      f('color', 'color4', 'Track RGBA', unit),
      f('fillColor', 'color4', 'Filled part RGBA', unit),
      f('handleColor', 'color4', 'Handle RGBA', unit),
      f('imageBorder', 'color4', IMAGE_BORDER_HELP, positive),
      widgetImage('image', 'the track, times color'),
      widgetImage('fillImage', 'the filled part (cut at the value), times fillColor'),
      widgetImage('handleImage', 'the handle, times handleColor'),
    ],
    get: (o) => o.getComponent(Slider),
    create: () => new Slider(),
  },
  {
    key: 'progressBar',
    tool: 'set_progress_bar',
    title: 'Progress Bar',
    description:
      'A bar filled from fillOrigin by where value sits between min and max (health, loading, a cooldown); set value from a script. It ' +
      'takes no input. The fill is cut, not squeezed. Screen space by default.',
    saved: PROGRESS_FIELDS,
    fields: [
      f('space', 'enum', 'screen or world', { values: SPACES_2D }),
      f('anchor', 'enum', 'Screen space: the viewport point the position is measured from', { values: ANCHORS_2D }),
      f('layer', 'string', LAYER_HELP),
      f('order', 'number', 'Draw order within its layer'),
      f('value', 'number', 'The value'),
      f('min', 'number', 'Empty at this value'),
      f('max', 'number', 'Full at this value'),
      f('fillOrigin', 'enum', 'The side it fills from', { values: FILL_ORIGINS }),
      f('width', 'number', 'Width', positive),
      f('height', 'number', 'Height', positive),
      f('cornerRadius', 'number', 'Corner radius', positive),
      f('color', 'color4', 'Empty bar RGBA', unit),
      f('fillColor', 'color4', 'Fill RGBA', unit),
      f('imageBorder', 'color4', IMAGE_BORDER_HELP, positive),
      widgetImage('image', 'the empty bar, times color'),
      widgetImage('fillImage', 'the fill, times fillColor'),
    ],
    get: (o) => o.getComponent(ProgressBar),
    create: () => new ProgressBar(),
  },
  {
    key: 'textField',
    tool: 'set_text_field',
    title: 'Text Field',
    description:
      'A one-line box the player types into (a name, a chat line): clicking it gives it the keyboard (scripts get no keys meanwhile), ' +
      'textField.changed fires on every edit and textField.submitted on Enter; Esc lets go. Built games show the keyboard on touch screens. ' +
      'Screen space by default.',
    saved: TEXT_FIELD_FIELDS,
    fields: [
      f('space', 'enum', 'screen or world', { values: SPACES_2D }),
      f('anchor', 'enum', 'Screen space: the viewport point the position is measured from', { values: ANCHORS_2D }),
      f('layer', 'string', LAYER_HELP),
      f('order', 'number', 'Draw order within its layer'),
      f('interactable', 'boolean', 'Takes clicks, the focus and typing'),
      f('text', 'string', 'The text in it'),
      f('placeholder', 'string', 'Shown dimmed while it is empty'),
      f('maxLength', 'integer', 'The most characters it takes; 0 = any number', positive),
      f('password', 'boolean', 'Shows a dot for each character'),
      f('fontSize', 'number', 'Text size', { min: 1 }),
      f('width', 'number', 'Width', positive),
      f('height', 'number', 'Height', positive),
      f('cornerRadius', 'number', 'Corner radius', positive),
      f('color', 'color4', 'Box RGBA', unit),
      f('textColor', 'color4', 'Text and caret RGBA', unit),
      f('placeholderColor', 'color4', 'Placeholder RGBA', unit),
      f('imageBorder', 'color4', IMAGE_BORDER_HELP, positive),
      widgetImage('image', 'the box, times color'),
    ],
    get: (o) => o.getComponent(TextField),
    create: () => new TextField(),
  },
  {
    key: 'dropdown',
    tool: 'set_dropdown',
    title: 'Dropdown',
    description:
      'A box showing one of its options; clicking it opens the list below it, over everything, and picking one fires ' +
      'dropdown.changed (index, option). value is the index shown. Screen space by default.',
    saved: DROPDOWN_FIELDS,
    fields: [
      f('space', 'enum', 'screen or world', { values: SPACES_2D }),
      f('anchor', 'enum', 'Screen space: the viewport point the position is measured from', { values: ANCHORS_2D }),
      f('layer', 'string', LAYER_HELP),
      f('order', 'number', 'Draw order within its layer'),
      f('interactable', 'boolean', 'Takes clicks and the focus'),
      f('options', 'strings', 'The choices, top to bottom', { extra: true }),
      f('value', 'integer', 'The index of the option shown', positive),
      f('fontSize', 'number', 'Text size', { min: 1 }),
      f('width', 'number', 'Width', positive),
      f('height', 'number', 'Height of the box and of each option in the list', positive),
      f('cornerRadius', 'number', 'Corner radius', positive),
      f('color', 'color4', 'Box and list RGBA', unit),
      f('textColor', 'color4', 'Text RGBA', unit),
      f('imageBorder', 'color4', IMAGE_BORDER_HELP, positive),
      widgetImage('image', 'the box, times color'),
    ],
    get: (o) => o.getComponent(Dropdown),
    create: () => new Dropdown(),
  },
  {
    key: 'virtualStick',
    tool: 'set_virtual_stick',
    title: 'Virtual Stick',
    description:
      'An on-screen joystick for touch screens: dragging it presses its input action (a vector like the built-in move, or an axis) by how ' +
      'far it is pushed. Screen space, anchored bottom-left by default.',
    saved: STICK_FIELDS,
    fields: [
      f('space', 'enum', 'screen or world', { values: SPACES_2D }),
      f('anchor', 'enum', 'Screen space: the viewport point the position is measured from', { values: ANCHORS_2D }),
      f('layer', 'string', LAYER_HELP),
      f('order', 'number', 'Draw order within its layer'),
      f('interactable', 'boolean', 'Takes touches'),
      f('radius', 'number', 'Radius of its base', positive),
      f('action', 'string', 'The input action it drives (default move)'),
      f('color', 'color4', 'Base RGBA', unit),
      f('knobColor', 'color4', 'Knob RGBA', unit),
    ],
    get: (o) => o.getComponent(VirtualStick),
    create: () => new VirtualStick(),
  },
  {
    key: 'layout2d',
    tool: 'set_layout_2d',
    title: 'Layout 2D',
    description:
      "Stacks the object's 2D children (buttons, text, shapes) in a column from the top or a row from the left, spacing apart and " +
      'centered on the object; it sets their positions every frame. Good for menus.',
    saved: LAYOUT2D_FIELDS,
    fields: [
      f('direction', 'enum', 'column or row', { values: LAYOUT_DIRECTIONS }),
      f('spacing', 'number', 'Gap between children'),
      f('align', 'enum', 'How children line up across: start (left/top), center or end', { values: LAYOUT_ALIGNS }),
    ],
    get: (o) => o.getComponent(Layout2D),
    create: () => new Layout2D(),
  },
  {
    key: 'mask2d',
    tool: 'set_mask_2d',
    title: 'Mask 2D',
    description:
      "A rectangle centered on the object that cuts the 2D drawn by the object and everything under it (in the same space) to its area, " +
      'for scrolling lists and panels: move a child to scroll its content. Masks nest; clicks skip what they hide. It draws nothing.',
    saved: MASK2D_FIELDS,
    fields: [
      f('space', 'enum', 'world or screen (it only cuts 2D of its own space)', { values: SPACES_2D }),
      f('anchor', 'enum', 'Screen space: the viewport point the position is measured from', { values: ANCHORS_2D }),
      f('width', 'number', 'Width in local units', positive),
      f('height', 'number', 'Height in local units', positive),
    ],
    get: (o) => o.getComponent(Mask2D),
    create: (_o, v) => (v.space === 'screen' ? new Mask2D({ space: 'screen', width: 300, height: 200 }) : new Mask2D()),
  },
  {
    key: 'sceneStreamer',
    tool: 'set_scene_streamer',
    title: 'Scene Streamer',
    description:
      "Streams a scene of the build in around the object: while the game runs, it's loaded into the running scene (under an object named " +
      "after it, at this object's position) when the target comes within radius, and unloaded when the target is a quarter further away. " +
      'Split a big level into chunk scenes and place a streamer for each.',
    saved: STREAMER_FIELDS,
    fields: [
      f('sceneName', 'string', 'The build scene to stream in, by name'),
      f('radius', 'number', 'How near the target comes before it loads (meters)', positive),
      f('target', 'string', 'The object whose distance counts, by name (the player); empty: the active camera'),
    ],
    get: (o) => o.getComponent(SceneStreamer),
    create: () => new SceneStreamer(),
  },
  {
    key: 'navMeshSurface',
    tool: 'set_nav_mesh_surface',
    title: 'NavMesh Surface',
    description:
      "Bakes the walkable area (a navmesh) that NavMesh Agents of its agentType walk on, from the scene's geometry, when the game runs: " +
      'floors no steeper than maxSlope with agentHeight of headroom, joined by steps up to stepHeight, kept agentRadius from walls and ' +
      "edges. It bakes from what stands still: not agents, characters, moving bodies or obstacles. One is usually enough (on an empty, or " +
      "on the level's root with include children). Check it with bake_nav_mesh and find_path.",
    saved: NAV_SURFACE_FIELDS,
    fields: [
      f('agentType', 'string', 'Agents and queries of this agent type use it (default empty)'),
      f('agentRadius', 'number', 'How far agents keep from walls and edges (meters)', positive),
      f('agentHeight', 'number', 'Headroom agents need (meters)', { min: 0.05 }),
      f('maxSlope', 'number', 'Steepest walkable slope (degrees)', { min: 0, max: 89 }),
      f('stepHeight', 'number', 'Highest step agents climb (meters)', positive),
      f('cellSize', 'number', 'Width of the voxels the scene is measured in (meters): smaller follows the geometry closer, bakes slower', { min: 0.01, max: 10 }),
      f('cellHeight', 'number', 'Height of the voxels (meters)', { min: 0.01, max: 10 }),
      f('minIslandArea', 'number', 'Walkable areas smaller than this are dropped, like the tops of props (square meters)', positive),
      f('geometry', 'enum', 'meshes: render meshes; colliders: the shapes of static rigid bodies', { values: NAV_GEOMETRIES }),
      f('include', 'enum', "scene: everything in the scene; children: only this object and what's under it", { values: NAV_INCLUDES }),
    ],
    get: (o) => o.getComponent(NavMeshSurface),
    create: () => new NavMeshSurface(),
  },
  {
    key: 'navMeshAgent',
    tool: 'set_nav_mesh_agent',
    title: 'NavMesh Agent',
    description:
      'Walks the object over the navmesh of its agentType while the game runs: scripts call setDestination(point) on it (getComponent(' +
      'NavMeshAgent)) and it follows the path, accelerating and braking, turning its local -Z toward where it goes and steering round ' +
      'other agents. It stands baseOffset below the object (the pivot of a character whose origin is its center: half its height).',
    saved: NAV_AGENT_FIELDS,
    fields: [
      f('agentType', 'string', 'It walks on the NavMesh Surface of this agent type (default empty)'),
      f('speed', 'number', 'Top speed (meters per second)', positive),
      f('acceleration', 'number', 'How fast it speeds up and slows down (meters per second squared)', positive),
      f('angularSpeed', 'number', 'How fast it turns (degrees per second)', positive),
      f('stoppingDistance', 'number', 'It stops this far before its destination (meters)', positive),
      f('autoBraking', 'boolean', 'Slows down to stop at the destination (off: arrives at speed, for waypoints)'),
      f('updatePosition', 'boolean', 'It moves the object (off: scripts read nextPosition and move it)'),
      f('updateRotation', 'boolean', 'It turns the object toward where it goes'),
      f('avoidance', 'boolean', 'Steers round other agents and obstacles that do not carve'),
      f('avoidancePriority', 'integer', 'Lower matters more: others give way to it', { min: 0, max: 99 }),
      f('baseOffset', 'number', 'How far above the navmesh the object position is (meters)'),
    ],
    get: (o) => o.getComponent(NavMeshAgent),
    create: () => new NavMeshAgent(),
  },
  {
    key: 'navMeshObstacle',
    tool: 'set_nav_mesh_obstacle',
    title: 'NavMesh Obstacle',
    description:
      'A shape agents cannot walk through: cut out of the navmesh (carve, cut again when it moves) or, without carving, steered round ' +
      '(for things that keep moving). An upright box, or a cylinder of diameter size[0] and height size[1], at center in the object space. ' +
      "An obstacle's own meshes aren't baked into the navmesh.",
    saved: NAV_OBSTACLE_FIELDS,
    fields: [
      f('shape', 'enum', 'box or cylinder', { values: NAV_OBSTACLE_SHAPES }),
      f('center', 'vec3', 'Center in the object space'),
      f('size', 'vec3', 'Box: its size; cylinder: diameter (x) and height (y). Scaled with the object'),
      f('carve', 'boolean', 'Cut out of the navmesh (off: agents steer round it)'),
    ],
    get: (o) => o.getComponent(NavMeshObstacle),
    create: () => new NavMeshObstacle(),
  },
  {
    key: 'audioSource',
    tool: 'set_audio_source',
    title: 'Audio Source',
    description: 'Plays a sound clip from the object while the game runs (scripts call play(); playOnStart plays it when the object becomes live).',
    saved: AUDIO_SOURCE_FIELDS,
    fields: [
      f('volume', 'number', 'Volume', positive),
      f('pitch', 'number', 'Playback speed: 2 is an octave up', { min: 0.01 }),
      f('loop', 'boolean', 'Repeat'),
      f('playOnStart', 'boolean', 'Play when the object becomes live in a running game'),
      f('spatial', 'boolean', 'Heard from where the object is (off: same everywhere, for music and UI)'),
      f('minDistance', 'number', 'Spatial: full volume up to this distance', positive),
      f('maxDistance', 'number', 'Spatial: silent beyond this distance', positive),
      f('clip', 'sound', `An imported sound asset (path, name or id) or a synthesized preset: ${Object.keys(SFX_PRESETS).join(', ')}`, { extra: true }),
      f('bus', 'string', "The mixer bus it plays through (get_audio_buses: music, sfx…); '' for the master volume", { extra: true }),
    ],
    get: (o) => o.getComponent(AudioSource),
    create: () => new AudioSource({ clip: AudioClip.synth(SFX_PRESETS.blip, 'blip') }),
  },
  {
    key: 'animator',
    tool: 'set_animator',
    title: 'Animator',
    description:
      "Plays animation clips on the object and its descendants (imported models with animations get one). Clips come from the model's file " +
      'or .anim assets; state machines are edited in the editor.',
    saved: ANIMATOR_FIELDS,
    fields: [
      f('clip', 'string', "The clip played on start, by name ('' = the first)"),
      f('speed', 'number', 'Playback speed: negative plays backwards'),
      f('loop', 'boolean', 'Clips played by name start over at the end'),
      f('playOnStart', 'boolean', 'Starts playing when the game starts'),
      f('rootMotion', 'boolean', "Moves the object by the root bone's motion"),
      f('rootBone', 'string', "The root bone's path from this object ('' = automatic)"),
    ],
    get: (o) => o.getComponent(Animator),
    create: () => new Animator({ playOnStart: true }),
  },
];

export const componentSpec = (key: string): ComponentSpec | null => COMPONENTS.find((c) => c.key === key) ?? null;

/** The scene settings agents may change (Scene fields, `sky`, `post` and `physics`), grouped like saved scenes. */
export const SCENE_FIELDS: readonly FieldSpec[] = [
  f('ambientColor', 'color3', 'Ambient light color (linear), used while the sky mode is color', positive),
  f('ambientIntensity', 'number', 'Ambient light strength (keep it low, 0.1–0.3)', positive),
  f('background', 'color3', 'Clear color shown when the sky mode is color (display space, 0–1)', unit),
  f('exposure', 'number', 'Brightness of the whole image before tone mapping', { min: 0.0001 }),
  f('shadowDistance', 'number', 'How far from the camera directional-light shadows reach', { min: 0.01 }),
  f('shadowCascades', 'integer', 'Shadow map cascades over that distance', { min: 1, max: 4 }),
  f('uiHeight', 'number', 'Screen-space 2D (HUD, UI) is laid out for a view this many pixels tall and scaled to the real one; 0 = unscaled', positive),
  f('uiWidth', 'number', 'The width of that view: screen-space 2D is also kept within the real width (the smaller scale wins), so a landscape UI fits a portrait phone; 0 = only the height scales', positive),
];

export const SKY_SPEC: readonly FieldSpec[] = [
  f('mode', 'enum', "color (the flat background), gradient (top → horizon → ground with a sun disc toward the first directional light) or image (a 2:1 panorama)", { values: SKY_MODES }),
  f('top', 'color3', 'Gradient: color overhead (linear; a daylight sky is about 0.05–0.5)', positive),
  f('horizon', 'color3', 'Gradient: color at the horizon (linear)', positive),
  f('ground', 'color3', 'Gradient: color below the horizon (linear)', positive),
  f('sunSize', 'number', 'Gradient: sun disc diameter in degrees (0 hides it)', positive),
  f('sunGlow', 'number', 'Gradient: haze around the sun', positive),
  f('intensity', 'number', 'Image: brightness multiplier', positive),
  f('rotation', 'number', 'Image: turn around the vertical axis, degrees'),
  f('lighting', 'number', 'Gradient and image: how strongly the sky lights the scene', positive),
  f('texture', 'texture', "Image: a panorama image asset (path, name or id); '' removes it", { extra: true }),
];

export const POST_SPEC: readonly FieldSpec[] = [
  f('antialiasing', 'enum', 'msaa (sharp edges) or taa (temporal: also smooths shading, slightly softer)', { values: ANTIALIASING_MODES }),
  f('bloom', 'number', 'Bloom strength; 0 turns bloom off', positive),
  f('bloomThreshold', 'number', 'Brightness where bloom starts', positive),
  f('bloomScatter', 'number', 'How far the glow spreads', unit),
];

export const FOG_SPEC: readonly FieldSpec[] = [
  f('density', 'number', 'How thick the fog is, about the fraction of light lost per meter (0.002 hazy distance, 0.02 thick); 0 turns it off', positive),
  f('color', 'color3', 'What surfaces fade into (linear, tone mapped like a light)', positive),
  f('start', 'number', 'Meters from the camera before fog begins', positive),
  f('heightFalloff', 'number', 'How fast it thins above `height`, per meter: 0 even everywhere, about 0.05 to lie in valleys', positive),
  f('height', 'number', 'The height (y) where it is as thick as `density`'),
  f('sky', 'number', 'How much of the fog covers a gradient or image sky', unit),
];


/** The JSON schema of one field's value. */
export function fieldSchema(spec: FieldSpec): Schema {
  const d = spec.description;
  switch (spec.kind) {
    case 'number':
      return number(d, spec.min, spec.max);
    case 'integer':
      return integer(d, spec.min, spec.max);
    case 'boolean':
      return boolean(d);
    case 'string':
    case 'texture':
    case 'sound':
      return string(d);
    case 'enum':
      return string(d, spec.values);
    case 'vec3':
    case 'color3':
      return tuple(3, d, spec.min, spec.max);
    case 'color4':
      return tuple(4, d, spec.min, spec.max);
    case 'numbers':
      return array(number(), d);
    case 'strings':
      return array(string(), d);
    case 'range':
      return tuple(2, d, spec.min, spec.max);
  }
}

/** The properties of a set_<component> tool (plus whatever the caller adds, like the object). */
export function fieldsSchema(fields: readonly FieldSpec[]): Record<string, Schema> {
  return Object.fromEntries(fields.map((s) => [s.key, fieldSchema(s)]));
}
