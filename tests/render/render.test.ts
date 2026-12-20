// Headless renderer smoke test: runs the real engine through Dawn (the
// `webgpu` npm package) on the machine's GPU, checks math / loaders / picking /
// gizmo logic, renders the demo scene and writes tests/.out/frame.png.
// Run via `npm run test:render` (see tests/render/run.mjs).
import { create, globals } from 'webgpu';
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const ROOT = process.env.PROJECT_ROOT!;
const OUT = process.env.OUT_DIR!;


Object.assign(globalThis, globals);
const gpu = create([]);
Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true });
(globalThis as any).window = globalThis;
(globalThis as any).devicePixelRatio = 1;
(globalThis as any).createImageBitmap = async () => {
  throw new Error('createImageBitmap unavailable headless');
};

const engine = await import('@root/src/engine/index.ts');
const { Gizmo } = await import('@root/src/editor/gizmo.ts');
const { buildDemoScene } = await import('@root/src/demo.ts');
const { Renderer, Scene, Camera, CameraComponent, GameObject, OverlayBuilder, loadGLTF, loadOBJ, quat, mat4, vec3, raycastScene, worldBounds, boxCorners } = engine;

// Seeded, so frame.png is the same from run to run (the demo's flickering light is random) and a refactor of the
// renderer can be checked to leave it pixel-identical.
{
  let seed = 1;
  Math.random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
}

let failures = 0;
const check = (name: string, ok: boolean, info = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`);
  if (!ok) failures++;
};

// ---- math
{
  const q = quat.fromEulerDeg(30, -45, 60);
  const e = quat.toEulerDeg(q);
  check('euler roundtrip', Math.abs(e[0] - 30) < 1e-4 && Math.abs(e[1] + 45) < 1e-4 && Math.abs(e[2] - 60) < 1e-4, e.map((x: number) => x.toFixed(3)).join(','));
  const m = mat4.fromTRS([1, 2, 3], q, [2, 3, 4]);
  const d = mat4.decompose(m);
  const qd = d.r[3] < 0 ? d.r.map((x: number) => -x) : d.r;
  check('decompose', vec3.equals(d.t, [1, 2, 3], 1e-5) && vec3.equals(d.s, [2, 3, 4], 1e-5) && qd.every((v: number, i: number) => Math.abs(v - q[i]) < 1e-5));
  const inv = mat4.invert(m)!;
  const id = mat4.multiply(m, inv);
  check('invert', id.every((v: number, i: number) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) < 1e-5));
  const r = quat.rotateVec3(quat.fromAxisAngle([0, 1, 0], Math.PI / 2), [1, 0, 0]);
  check('rotateVec3', vec3.equals(r, [0, 0, -1], 1e-6), r.join(','));
  const lr = quat.lookRotation([1, -1, 0]);
  const f = quat.rotateVec3(lr, [0, 0, -1]);
  check('lookRotation', vec3.equals(f, vec3.normalize([1, -1, 0]), 1e-5));
  const o = mat4.orthoReversedZ(-2, 2, -1, 1, 0.5, 20);
  const zn = vec3.transformPoint(o, [0, 0, -0.5])[2], zf = vec3.transformPoint(o, [0, 0, -20])[2];
  check('orthoReversedZ', Math.abs(zn - 1) < 1e-6 && Math.abs(zf) < 1e-6, `${zn}, ${zf}`);
}

// ---- cameras: active camera selection, view from the owning object, orthographic rays
{
  const s = new Scene();
  const a = s.add(new GameObject('A'));
  a.camera = new CameraComponent();
  const rig = s.add(new GameObject('Rig'));
  rig.transform.position = [0, 2, 0];
  rig.transform.rotation = quat.fromEulerDeg(0, 90, 0);
  const b = rig.add(new GameObject('B'));
  b.camera = new CameraComponent({ projection: 'orthographic', orthoSize: 3, priority: 1 });
  b.transform.position = [0, 0, 5];
  s.updateMatrices();
  check('active camera by priority', s.activeCamera() === b);
  b.visible = false;
  check('hidden camera inactive', s.activeCamera() === a);
  b.visible = true;
  const view = b.camera.applyTo(new Camera(), b.worldMatrix, 4);
  // The rig's 90° yaw turns B's local +Z offset into world +X and its -Z view direction into world -X.
  const ok = vec3.equals(view.position, [5, 2, 0], 1e-5) && vec3.equals(view.forward(), [-1, 0, 0], 1e-5) && vec3.equals(view.target, [1, 2, 0], 1e-5);
  check('camera view from object', ok && view.orthographic && view.orthoSize === 3, `${view.position} → ${view.target}`);
  view.aspect = 2;
  const r1 = view.screenRay(0, 0, 200, 100), r2 = view.screenRay(200, 100, 200, 100);
  check('orthographic rays parallel', vec3.equals(r1.dir, r2.dir, 1e-4) && Math.abs(r1.origin[1] - r2.origin[1] - 6) < 1e-3, `${r1.origin} / ${r2.origin}`);
  check('orthographic world per pixel', Math.abs(view.worldPerPixel([0, 0, 0], 100) - 0.06) < 1e-9);
  const copy = b.clone();
  check('camera clone', copy.camera !== b.camera && copy.camera.projection === 'orthographic' && copy.camera.priority === 1);
}

// ---- physics (CPU only): resting contacts, stacking, bouncing, sleeping
{
  const { GameObject, RigidBody, fitCollider, createCube, createSphere, createPlane, initPhysics } = engine;
  await initPhysics();
  const body = (name: string, mesh: any, pos: number[], type = 'dynamic', opts: any = {}) => {
    const o = new GameObject(name);
    o.mesh = mesh;
    o.transform.position = pos;
    o.rigidBody = new RigidBody(type, opts);
    fitCollider(o.rigidBody, mesh);
    Object.assign(o.rigidBody, opts);
    return o;
  };
  const world = new Scene();
  world.add(body('Floor', createPlane(30, 1), [0, 0, 0], 'static'));
  const box = world.add(body('Box', createCube(1), [0, 2, 0]));
  box.transform.setEulerDeg(25, 10, 15);
  const ball = world.add(body('Ball', createSphere(0.5), [3, 3, 0], 'dynamic', { shape: 'sphere' }));
  const bouncy = world.add(body('Bouncy', createSphere(0.5), [-3, 3, 0], 'dynamic', { shape: 'sphere', restitution: 0.8 }));
  const stack = [0, 1, 2].map((i) => world.add(body(`Stack ${i}`, createCube(1), [0, 0.5 + i, 4])));
  const pushed = world.add(body('Pushed', createCube(1), [-4, 0.5, 4], 'dynamic', { velocity: [3, 0, 0] }));
  world.physics.reset(world);
  let bounced = false, apex = 0;
  for (let i = 0; i < 360; i++) {
    world.update(1 / 60, i / 60, true);
    if (bouncy.rigidBody.velocity[1] > 0.5) bounced = true;
    if (bounced) apex = Math.max(apex, bouncy.transform.position[1]);
  }
  const p = (o: any) => o.transform.position;
  const up = (o: any) => Math.max(...[[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((a) => Math.abs(quat.rotateVec3(o.transform.rotation, a)[1])));
  const finite = [box, ball, bouncy, pushed, ...stack].every((o) => [...p(o), ...o.transform.rotation].every(Number.isFinite));
  check('physics finite', finite);
  check('physics box lands flat', Math.abs(p(box)[1] - 0.5) < 0.03 && up(box) > 0.999, `y=${p(box)[1].toFixed(4)} up=${up(box).toFixed(5)}`);
  check('physics sphere rests', Math.abs(p(ball)[1] - 0.5) < 0.03 && Math.abs(p(ball)[0] - 3) < 1e-3, p(ball).map((x: number) => x.toFixed(4)).join(','));
  check('physics restitution bounces', apex > 1.4 && apex < 3, `apex=${apex.toFixed(3)}`);
  const top = p(stack[2]);
  check('physics stack is stable', Math.abs(top[1] - 2.5) < 0.05 && Math.hypot(top[0], top[2] - 4) < 0.05, top.map((x: number) => x.toFixed(4)).join(','));
  check('physics friction stops slide', pushed.rigidBody.velocity[0] < 1e-3 && p(pushed)[0] > -3.6 && p(pushed)[0] < -2.5, `x=${p(pushed)[0].toFixed(3)}`);
  const awake = [box, ...stack].filter((o: any) => !o.rigidBody.sleeping);
  check('physics bodies sleep', awake.length === 0, awake.map((o: any) => `${o.name} v=${vec3.length(o.rigidBody.velocity).toFixed(4)} w=${vec3.length(o.rigidBody.angularVelocity).toFixed(4)}`).join('; '));
}

// ---- TypeScript type stripper: compare against esbuild on a corpus and on the repo's own sources
{
  const esbuild = await import('esbuild');
  const { readdirSync, statSync } = await import('node:fs');
  const { CORPUS } = await import('./ts-corpus');
  const { stripTypes, TranspileError } = engine;
  const tsconfigRaw = { compilerOptions: { useDefineForClassFields: true, verbatimModuleSyntax: true, target: 'es2022' } };
  // minifyIdentifiers is left off: esbuild picks short names by character frequency, which types change.
  const min = async (code: string, loader: 'js' | 'ts') => (await esbuild.transform(code, { loader, minifySyntax: true, minifyWhitespace: true, tsconfigRaw, target: 'es2022' })).code;
  const compare = async (src: string): Promise<string | null> => {
    let out: string;
    try {
      out = stripTypes(src).code;
    } catch (e: any) {
      return `strip error: ${e.message} @${e.line}:${e.column}`;
    }
    if (out.length !== src.length || out.split('\n').length !== src.split('\n').length) return 'positions not preserved';
    let mine: string;
    try {
      mine = await min(out, 'js');
    } catch (e: any) {
      return `invalid JS: ${e.errors?.[0]?.text} @${e.errors?.[0]?.location?.line}`;
    }
    return mine === (await min(src, 'ts')) ? null : 'output differs from esbuild';
  };
  const corpusFails: string[] = [];
  for (const [i, src] of CORPUS.entries()) {
    const r = await compare(src);
    if (r) corpusFails.push(`#${i} ${r}`);
  }
  check('ts strip corpus matches esbuild', corpusFails.length === 0, corpusFails.join('; ') || `${CORPUS.length} snippets`);
  // Parameter properties aren't erasable, so files using them are skipped.
  const walk = (d: string): string[] => readdirSync(d).flatMap((f: string) => (statSync(`${d}/${f}`).isDirectory() ? walk(`${d}/${f}`) : f.endsWith('.ts') ? [`${d}/${f}`] : []));
  const srcFails: string[] = [];
  let compared = 0;
  for (const f of walk(ROOT + '/src')) {
    const src = readFileSync(f, 'utf8');
    try {
      stripTypes(src);
    } catch (e) {
      if (e instanceof TranspileError && e.message.startsWith('Parameter properties')) continue;
    }
    compared++;
    const r = await compare(src);
    if (r) srcFails.push(`${f.slice(ROOT.length + 1)}: ${r}`);
  }
  check('ts strip engine sources match esbuild', srcFails.length === 0 && compared >= 15, srcFails.join('; ') || `${compared} files`);
  const errorAt = (src: string) => {
    try {
      stripTypes(src);
      return 'no error';
    } catch (e: any) {
      return `${e.line}:${e.column}`;
    }
  };
  check(
    'ts strip rejects non-erasable syntax',
    errorAt('let a = 1;\nenum E { A }') === '2:1' && errorAt('namespace N { }') === '1:1' && errorAt('class A {\n  constructor(private x: number) {}\n}') === '2:15' && errorAt('@dec class A {}') === '1:1',
    [errorAt('let a = 1;\nenum E { A }'), errorAt('class A {\n  constructor(private x: number) {}\n}')].join(' '),
  );
  check('ts strip reports syntax errors', errorAt('function f(a: number {\n}') === '1:22' && errorAt('let s = "abc') === '1:9', `${errorAt('function f(a: number {\n}')} ${errorAt('let s = "abc')}`);
}

// ---- behaviour scripts: compile, parameters, runtime errors, hot reload
{
  const { GameObject, ScriptAsset } = engine;
  const source = `import { Script, vec3, type Vec3 } from 'messier';

export default class Mover extends Script {
  speed: number = 2;
  private steps = 0;
  _internal = 1;
  label = 'not a number';

  update(dt: number): void {
    this.steps++;
    const p: Vec3 = this.object.transform.position;
    this.object.transform.position = vec3.add(p, [this.speed * dt, 0, 0]);
    if (p[0] > 1) (null as any).boom();
  }
}
`;
  const world = new Scene();
  const asset = world.scripts.add(new ScriptAsset('Mover', source));
  const ok = asset.compile();
  check('script compiles', ok && asset.diagnostics.length === 0, JSON.stringify(asset.diagnostics));
  check('script fields become params', JSON.stringify(asset.defaults) === '{"speed":2}', JSON.stringify(asset.defaults));
  const obj = world.add(new GameObject('Mover obj'));
  const b = obj.attachComponent(asset.create({ speed: 4 }));
  check('script param overrides', b.params.speed === 4 && Object.keys(b.params).join() === 'speed' && b.clone().params.speed === 4);
  const reported: any[] = [];
  world.scripts.onRuntimeError = (_s: any, d: any) => reported.push(d);
  // 0.4 per step; the 4th update moves to 1.6 and then throws, which pauses the behaviour.
  for (let i = 0; i < 10; i++) world.update(0.1, i * 0.1, true);
  const x = obj.transform.position[0];
  check('script runs and pauses on error', b.error !== null && Math.abs(x - 1.6) < 1e-6 && reported.length === 1, `x=${x} err=${b.error?.message}`);
  check('script runtime error maps to source line', b.error?.line === 13 && reported[0]?.object === 'Mover obj', `line ${b.error?.line}:${b.error?.column}`);

  // A broken edit keeps the last good class; a fixed one hot-swaps and keeps instance state.
  asset.source = source.replace('this.steps++;', 'this.steps++ +;');
  check('script compile error keeps old class', !asset.compile() && asset.compileError?.message !== undefined && asset.ctor !== null);
  asset.source = source.replace('if (p[0] > 1) (null as any).boom();', 'this.object.transform.position[1] = this.steps;');
  check('script recompiles', asset.compile());
  world.update(0.1, 1, true);
  const steps = (b as any).steps;
  check('script hot reload keeps state', b.error === null && steps === 5 && obj.transform.position[1] === 5, `steps=${steps} y=${obj.transform.position[1]}`);

  // Scripts reach their scene through the hierarchy.
  const probe = world.scripts.add(new ScriptAsset('SceneProbe', `import { Script } from 'messier';
export default class SceneProbe extends Script {
  update(): void { this.object.transform.position[2] = this.scene.findByName('Mover obj') ? 7 : -1; }
}
`));
  check('scene probe compiles', probe.compile(), JSON.stringify(probe.diagnostics));
  const holder = world.add(new GameObject('Holder'));
  const nested = holder.add(new GameObject('Nested'));
  const pb = nested.attachComponent(probe.create());
  world.update(0.1, 1.1, true);
  check('script sees its scene', nested.transform.position[2] === 7 && nested.scene === world, `z=${nested.transform.position[2]} err=${pb.error?.message}`);
  world.remove(holder);
  check('detached object has no scene', nested.scene === null && new GameObject().scene === null);

  // A start() that threw is re-run after the fix instead of resuming the half-started instance.
  const starter = world.scripts.add(new ScriptAsset('Starter', `import { Script } from 'messier';
export default class Starter extends Script {
  target: any = null;
  start(): void { this.target = this.find('Taget')!; this.target.name; }
  update(): void { this.target.transform.position[0] = 9; }
}
`));
  check('starter compiles', starter.compile(), JSON.stringify(starter.diagnostics));
  const starterObj = world.add(new GameObject('Starter obj'));
  const sb = starterObj.attachComponent(starter.create());
  const target = world.add(new GameObject('Target'));
  world.update(0.1, 1.15, true);
  check('script start() error pauses', sb.error !== null);
  starter.source = starter.source.replace("'Taget'", "'Target'");
  starter.compile();
  world.update(0.1, 1.2, true);
  check('fixed start() re-runs on hot swap', sb.error === null && target.transform.position[0] === 9, `err=${sb.error?.message}`);

  // Field initializers can't reach the scene yet; the compile error says so.
  const early = new ScriptAsset('Early', `import { Script } from 'messier';
export default class Early extends Script {
  cam = this.scene.activeCamera();
}
`);
  check('scene in field initializer explains itself', !early.compile() && /start\(\) on/.test(early.compileError?.message ?? ''), early.compileError?.message);

  const bad = (src: string) => {
    const a = new ScriptAsset('Bad', src);
    a.compile();
    return a.compileError?.message ?? 'none';
  };
  const forms = new ScriptAsset('Forms', `import * as M from 'messier';
import { Script as Base, type GameObject } from 'messier';
export const K: number = 3;
export function helper<T>(x: T): T { return x; }
export interface Shape { k: number }
export default class extends Base { k = helper(K) * (M.DEG2RAD > 0 ? 1 : 0); }
`);
  check('script module forms', forms.compile() && forms.defaults.k === 3, JSON.stringify(forms.diagnostics));
  check(
    'script rejects bad modules',
    bad(`import { Nope } from 'messier';`).includes("'Nope' is not exported") &&
      bad(`import { x } from 'fs';`).includes("another script ('./Name')") &&
      bad(`const a = 1;`) === 'none' &&
      bad(`export default class A {}`).includes('extends Script'),
  );
}

// ---- fake canvas
const W = 960, H = 540;
let current: GPUTexture | null = null;
let device: GPUDevice | null = null;
const fakeContext = {
  configure(cfg: GPUCanvasConfiguration) {
    device = cfg.device;
    (fakeContext as any).format = cfg.format;
  },
  // Sized like the canvas, as a browser's is (a quality tier's render scale makes it smaller).
  getCurrentTexture() {
    const w = canvas.width || W, h = canvas.height || H;
    if (current && (current.width !== w || current.height !== h)) current = null;
    current ??= device!.createTexture({ size: [w, h], format: (fakeContext as any).format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    return current;
  },
};
const canvas: any = { clientWidth: W, clientHeight: H, width: 0, height: 0, getContext: () => fakeContext };

const renderer = await Renderer.create(canvas);
// The checks below read RenderStats in the frame they render: the CPU path. GPU culling (counts a few frames late) has
// its own block, which compares it with the CPU path.
const gpuCullingAvailable = renderer.device.features.has('indirect-first-instance');
renderer.gpuCulling = false;
const errors: string[] = [];
renderer.device.addEventListener('uncapturederror', (e: any) => errors.push(e.error.message));

// ---- scene
const scene = new Scene();
buildDemoScene(scene);
const resolver = (dir: string) => async (uri: string) => {
  const b = readFileSync(`${dir}/${uri}`);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};
const glbBytes = readFileSync(ROOT + '/public/models/lantern.glb');
const lantern = await loadGLTF(glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength), 'lantern', resolver(ROOT + '/public/models'));
lantern.transform.position = [3.5, 0, 2.5];
scene.add(lantern);
let lanternMeshes = 0, lanternLights = 0;
lantern.traverse((o: any) => {
  if (o.mesh) lanternMeshes++;
  if (o.light) lanternLights++;
});
check('glTF hierarchy', lanternMeshes === 4 && lanternLights === 1, `${lanternMeshes} meshes, ${lanternLights} lights`);
const ico = await loadOBJ(readFileSync(ROOT + '/public/models/icosahedron.obj', 'utf8'), 'icosahedron', resolver(ROOT + '/public/models'));
ico.transform.position = [-3.2, 0.9, -3];
scene.add(ico);
check('OBJ groups/materials', ico.children.length === 2 && ico.children[0].material.name === 'Crystal', `${ico.children.length} children`);
{
  // Minimal glTF with an orthographic and a perspective camera (no buffers needed).
  const json = {
    asset: { version: '2.0' },
    cameras: [
      { type: 'perspective', perspective: { yfov: Math.PI / 3, znear: 0.2 } },
      { type: 'orthographic', orthographic: { xmag: 4, ymag: 2, znear: 0.5, zfar: 50 } },
    ],
    nodes: [{ name: 'P', camera: 0 }, { name: 'O', camera: 1, translation: [0, 1, 0] }],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(json));
  const root = await loadGLTF(bytes.buffer, 'cams', async () => new ArrayBuffer(0));
  const p = root.children[0].camera, o = root.children[1].camera;
  check('glTF cameras', Math.abs(p.fovDeg - 60) < 1e-6 && p.near === 0.2 && p.far === 1000 && o.projection === 'orthographic' && o.orthoSize === 2 && o.far === 50,
    JSON.stringify([p, o]));
}
check('OBJ triangles', ico.children.reduce((n: number, c: any) => n + c.mesh.triangleCount, 0) === 20);

// ---- scene & project persistence
{
  const { Project, ProjectResources, ScriptAsset, Mesh, serializeScene, applySceneData, loadModelAsset, AudioSource, AudioClip, SFX_PRESETS } = engine;
  const src = new Scene();
  buildDemoScene(src);
  for (const s of src.scripts.scripts) s.compile();
  const { model, asset } = await loadModelAsset('lantern.glb', glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength), resolver(ROOT + '/public/models'));
  src.add(model);
  const gold = src.findByName('Gold Sphere');
  gold.material.roughness = 0.77;
  gold.transform.scale = [1, 2, 3];
  src.findByName('Torus').rigidBody = new engine.RigidBody('static', { shape: 'capsule', radius: 0.3, height: 1.7, isTrigger: true, layer: 2, collidesWith: 0b101 });
  src.findByName('Floor').attachComponent(new engine.WaterVolume({ density: 3, flow: [0.5, 0, 0] }));
  src.findByName('Pillars')?.attachComponent(new engine.LODGroup({ levels: [0.4, 0.2], cull: true }));
  src.findByName('Floor').attachComponent(new engine.NavMeshSurface({ agentType: 'big', agentRadius: 0.9, geometry: 'colliders', include: 'children' }));
  src.findByName('Gold Sphere').attachComponent(new engine.NavMeshAgent({ speed: 6, avoidance: false, baseOffset: 0.5 }));
  src.findByName('Plastic Sphere').attachComponent(new engine.NavMeshObstacle({ shape: 'cylinder', size: [2, 3, 2], carve: false }));
  src.findByName('Torus').attachComponent(new engine.ParticleSystem({ rate: 25, shape: 'box', box: [2, 1, 3], lifetime: [0.5, 1], blend: 'alpha', space: 'local' }));
  src.findByName('Gold Sphere').rigidBody = new engine.RigidBody('dynamic', { shape: 'sphere', ccd: true });
  src.findByName('Plastic Sphere').attachComponent(new engine.CharacterController({ radius: 0.3, stepHeight: 0.5, collidesWith: 0b11 }));
  src.findByName('Torus').attachComponent(new engine.Joint('slider', { target: '../Floor', axis: [0, 1, 0], useLimits: true, motorForce: 5 }));
  src.ambientIntensity = 0.5;
  src.physics.gravity = [0, -5, 0];
  const glow = src.findByName('Glow Orb');
  glow.behaviours[0].params.size = 1.25; // a script override
  glow.attachComponent(new AudioSource({ clip: AudioClip.synth({ ...SFX_PRESETS.laser, frequency: 900 }), volume: 0.4, maxDistance: 25 }));
  const saveWarnings: string[] = [];
  const data = serializeScene(src, saveWarnings);

  const project = new Project();
  project.name = 'Test';
  project.scenes = [{ id: 'a', name: 'Main', data }];
  project.startScene = 'a';
  project.scripts = src.scripts.scripts.map((s: any) => ({ name: s.name, source: s.source }));
  project.assets = [asset, { id: 'unused', name: 'unused', files: [{ name: 'x.obj', bytes: new Uint8Array(8) }] }];
  const decoded = Project.decode(project.encode());
  check('project encode/decode', decoded.name === 'Test' && decoded.scenes.length === 1 && decoded.assets.length === 1 &&
    decoded.assets[0].files[0].bytes.byteLength === glbBytes.byteLength && decoded.scripts.map((s: any) => s.name).join() === 'Hover,Carousel,LapFlash',
    `${decoded.assets.length} assets, files ${decoded.assets[0]?.files.map((f: any) => `${f.name}:${f.bytes.byteLength}`).join(' ')}`);

  const dst = new Scene();
  for (const s of decoded.scripts) dst.scripts.add(new ScriptAsset(s.name, s.source)).compile();
  const res = new ProjectResources(decoded);
  const loadWarnings: string[] = [];
  await res.prepare(decoded.scenes[0].data, loadWarnings);
  applySceneData(dst, decoded.scenes[0].data, res, loadWarnings);
  const resaved = JSON.stringify(serializeScene(dst));
  let meshes = 0, lights = 0;
  dst.findByName('Lantern')?.traverse((o: any) => {
    if (o.mesh) meshes++;
    if (o.light) lights++;
  });
  const cubes = [dst.findByName('Crate 1'), dst.findByName('Crate 2')];
  check('scene round-trip', saveWarnings.length === 0 && loadWarnings.length === 0 && resaved === JSON.stringify(data),
    [...saveWarnings, ...loadWarnings].join('; ') || (resaved === JSON.stringify(data) ? `${resaved.length} chars` : 'resaved scene differs'));
  check('scene round-trip values', dst.findByName('Gold Sphere').material.roughness === 0.77 && vec3.equals(dst.findByName('Gold Sphere').transform.scale, [1, 2, 3]) &&
    dst.ambientIntensity === 0.5 && dst.physics.gravity[1] === -5 && dst.findByName('Glow Orb').behaviours[0].params.size === 1.25 &&
    dst.findByName('Main Camera').camera.fovDeg === 50 && cubes[0].mesh === cubes[1].mesh &&
    dst.findByName('Glow Orb').getComponent(AudioSource).clip.sfx.frequency === 900 && dst.findByName('Glow Orb').getComponent(AudioSource).maxDistance === 25);
  const pill = dst.findByName('Torus').rigidBody;
  check('scene round-trip capsule collider', pill?.shape === 'capsule' && pill.radius === 0.3 && pill.height === 1.7 && pill.isTrigger && pill.layer === 2 && pill.collidesWith === 0b101,
    JSON.stringify(pill && [pill.shape, pill.radius, pill.height, pill.isTrigger, pill.layer, pill.collidesWith]));
  const hero = dst.findByName('Plastic Sphere').getComponent(engine.CharacterController);
  check('scene round-trip character controller', hero?.radius === 0.3 && hero.stepHeight === 0.5 && hero.collidesWith === 0b11, JSON.stringify(hero && [hero.radius, hero.stepHeight, hero.collidesWith]));
  const fx = dst.findByName('Torus').getComponent(engine.ParticleSystem);
  check('scene round-trip particle system', fx?.rate === 25 && fx.shape === 'box' && fx.box[2] === 3 && fx.lifetime[1] === 1 && fx.blend === 'alpha' && fx.space === 'local',
    JSON.stringify(fx && [fx.rate, fx.shape, fx.box, fx.lifetime, fx.blend, fx.space]));
  const surface = dst.findByName('Floor').getComponent(engine.NavMeshSurface);
  const walker = dst.findByName('Gold Sphere').getComponent(engine.NavMeshAgent);
  const post = dst.findByName('Plastic Sphere').getComponent(engine.NavMeshObstacle);
  check('scene round-trip navigation', surface?.agentType === 'big' && surface.agentRadius === 0.9 && surface.geometry === 'colliders' && surface.include === 'children' &&
    walker?.speed === 6 && !walker.avoidance && walker.baseOffset === 0.5 && post?.shape === 'cylinder' && post.size[1] === 3 && !post.carve);
  const lodGroup = dst.findByName('Pillars')?.getComponent(engine.LODGroup);
  check('scene round-trip LOD group', !src.findByName('Pillars') || (lodGroup?.levels.join() === '0.4,0.2' && lodGroup.cull === true), JSON.stringify(lodGroup && [lodGroup.levels, lodGroup.cull]));
  const pond = dst.findByName('Floor').getComponent(engine.WaterVolume);
  check('scene round-trip water volume and CCD', pond?.density === 3 && pond.flow[0] === 0.5 && dst.findByName('Gold Sphere').rigidBody?.ccd === true,
    JSON.stringify(pond && [pond.density, pond.flow, dst.findByName('Gold Sphere').rigidBody?.ccd]));
  const slider = dst.findByName('Torus').getComponent(engine.Joint);
  check('scene round-trip joint', slider?.type === 'slider' && slider.target === '../Floor' && slider.useLimits && slider.motorForce === 5 && slider.axis[1] === 1,
    JSON.stringify(slider && [slider.type, slider.target, slider.useLimits, slider.motorForce, slider.axis]));
  check('scene round-trip asset meshes', meshes === 4 && lights === 1, `${meshes} meshes, ${lights} lights`);

  // Problems are reported, not thrown.
  const runtime = new Scene();
  const custom = new GameObject('Custom');
  custom.mesh = Mesh.fromArrays('tri', [0, 0, 0, 1, 0, 0, 0, 1, 0], null, null, null);
  runtime.add(custom);
  const runtimeWarnings: string[] = [];
  const runtimeData = serializeScene(runtime, runtimeWarnings);
  runtimeData.objects.push({ name: 'Broken', position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], visible: true, castShadows: true,
    mesh: { asset: 'gone', index: 0 }, behaviours: [{ script: 'Missing', enabled: true, overrides: {} }, { type: 'Nope', enabled: true, params: {} }] });
  const brokenScene = new Scene();
  const brokenWarnings: string[] = [];
  const brokenRes = new ProjectResources(new Project());
  await brokenRes.prepare(runtimeData, brokenWarnings);
  applySceneData(brokenScene, runtimeData, brokenRes, brokenWarnings);
  const broken = brokenScene.findByName('Broken');
  check('scene load problems are warnings', runtimeWarnings.length === 1 && !!broken && broken.mesh === null && broken.behaviours.length === 0 && brokenWarnings.length === 4,
    [...runtimeWarnings, ...brokenWarnings].join('; '));
  let newer = '';
  try {
    applySceneData(new Scene(), { ...data, version: 99 }, res);
  } catch (err) {
    newer = (err as Error).message;
  }
  check('newer scene version is rejected', /newer/.test(newer), newer);
}

// ---- keyboard input: edge state lasts one update, axes, and a script reading it
{
  const { GameObject, ScriptAsset, InputState, input } = engine;
  const k = new InputState();
  k.keyDown('KeyW');
  k.keyDown('KeyW'); // auto-repeat
  const first = k.isDown('KeyW') && k.pressed('KeyW', 'KeyX') && k.axis('vertical') === 1 && k.axis('horizontal') === 0;
  k.endFrame();
  const held = k.isDown('KeyW') && !k.pressed('KeyW');
  k.keyDown('KeyS'); // both sides cancel
  const cancel = k.axis('vertical') === 0;
  k.keyUp('KeyW');
  k.keyUp('KeyS');
  const up = !k.isDown('KeyW') && k.released('KeyW') && k.axis(['KeyQ'], ['KeyE']) === 0;
  k.keyDown('Space');
  k.keyUp('Space'); // a tap between two frames still counts as pressed once
  const tap = k.pressed('Space') && !k.isDown('Space');
  k.endFrame();
  k.keyDown('ArrowLeft');
  k.reset();
  check('input state', first && held && cancel && up && tap && !k.pressed('Space') && k.keys.length === 0, JSON.stringify({ first, held, cancel, up, tap }));

  const world = new Scene();
  const asset = world.scripts.add(new ScriptAsset('Player', `import { Script, input } from 'messier';
export default class Player extends Script {
  speed = 2;
  jumps = 0;
  update(dt: number): void {
    const p = this.object.transform.position;
    this.object.transform.position = [p[0] + input.axis('horizontal') * this.speed * dt, p[1], p[2] - input.axis('vertical') * this.speed * dt];
    if (input.pressed('Space')) this.jumps++;
  }
}
`));
  check('input script compiles', asset.compile(), JSON.stringify(asset.diagnostics));
  const obj = world.add(new GameObject('Player'));
  const b = obj.attachComponent(asset.create());
  input.reset();
  input.keyDown('KeyD');
  input.keyDown('ArrowUp');
  input.keyDown('Space');
  for (let i = 0; i < 5; i++) {
    world.update(0.1, i * 0.1, true);
    input.endFrame(); // what Engine.step does
  }
  input.reset();
  const [x, , z] = obj.transform.position;
  const jumps = (b as any).jumps;
  check('input drives a script', Math.abs(x - 1) < 1e-6 && Math.abs(z + 1) < 1e-6 && jumps === 1 && !b.error, `x=${x} z=${z} jumps=${jumps}`);
}

// Animate a bit so behaviours run.
for (let i = 0; i < 30; i++) scene.update(1 / 60, i / 60, true);
{
  const glow = scene.findByName('Glow Orb');
  const hover = glow.behaviours[0];
  check('demo script runs', hover?.typeName === 'Hover' && !hover.error && Math.abs(glow.transform.position[0] - -1) > 0.05, glow.transform.position.map((v: number) => v.toFixed(3)).join(','));
}

const camera = new Camera();
camera.aspect = W / H;

// ---- engine frame order: fixed steps → update → lateUpdate → render → deferred destroys
{
  const { Engine, Behaviour, GameObject, Time } = engine;
  // Its own canvas: the shared fake context is bound to the main renderer's device.
  let tex: GPUTexture | null = null;
  let dev: GPUDevice | null = null;
  let fmt: GPUTextureFormat = 'bgra8unorm';
  const ctx = {
    configure(cfg: GPUCanvasConfiguration) {
      dev = cfg.device;
      fmt = cfg.format;
    },
    getCurrentTexture() {
      return (tex ??= dev!.createTexture({ size: [64, 64], format: fmt, usage: GPUTextureUsage.RENDER_ATTACHMENT }));
    },
  };
  const eng = await Engine.create({ clientWidth: 64, clientHeight: 64, width: 0, height: 0, getContext: () => ctx } as any);
  const order: string[] = [];
  class Probe extends Behaviour {
    fixedUpdate() { order.push('fixed'); }
    update() { order.push('update'); }
    lateUpdate() { order.push('late'); GameObject.destroy(this.gameObject); }
    onDestroy() { order.push('destroy'); }
  }
  eng.scene.add(new GameObject('probe')).addComponent(Probe);
  eng.onBeforeRender(() => order.push('render'));
  eng.setPlaying(true);
  (eng as any).step(2.5 / 60);
  check('engine frame order', order.join() === 'fixed,fixed,update,late,render,destroy' && Time.frameCount === 1, order.join());
  eng.setPlaying(false);
}

// ---- raycast through the screen-space position of the spinning cube
const cube = scene.findByName('Spinning Cube');
const sp = camera.worldToScreen(cube.worldPosition(), W, H)!;
const hit = raycastScene(scene, camera.screenRay(sp[0], sp[1], W, H));
check('raycast picks cube', hit?.object === cube, hit?.object.name ?? 'none');

// ---- gizmo drag along X moves the cube along X only
{
  const g = new Gizmo(camera);
  const start = cube.worldPosition();
  const size = camera.worldPerPixel(start, H) * 110;
  const tip = camera.worldToScreen(vec3.add(start, [size * 0.6, 0, 0]), W, H)!;
  const picked = g.pick(cube, tip[0], tip[1], W, H);
  check('gizmo pick X', picked === 0, String(picked));
  g.begin(0, cube, camera.screenRay(tip[0], tip[1], W, H), tip[0], tip[1], H);
  const target = camera.worldToScreen(vec3.add(start, [size * 0.6 + 2, 0, 0]), W, H)!;
  g.update(cube, camera.screenRay(target[0], target[1], W, H), target[0], target[1]);
  g.end();
  const moved = vec3.sub(cube.worldPosition(), start);
  check('gizmo translate X', Math.abs(moved[0] - 2) < 1e-3 && Math.abs(moved[1]) < 1e-6 && Math.abs(moved[2]) < 1e-6, moved.map((x: number) => x.toFixed(4)).join(','));
  // put it back
  cube.setWorldPosition(start);
  scene.updateMatrices();
}

// ---- overlay: selection box + gizmo + light icons
const overlay = new OverlayBuilder();
overlay.begin(camera, H);
const g = new Gizmo(camera);
const sel = scene.findByName('Gold Sphere');
const b = worldBounds(sel)!;
overlay.wireBox(boxCorners(b.min, b.max), [1, 0.6, 0.15, 0.9], 1.5, true);
g.draw(overlay, sel, H);
scene.traverse((o: any) => {
  if (o.light) overlay.diamond([o.worldMatrix[12], o.worldMatrix[13], o.worldMatrix[14]], overlay.pixelSize([o.worldMatrix[12], o.worldMatrix[13], o.worldMatrix[14]]) * 7, [1, 1, 0.6, 1], true);
});

{
  // Through the demo's scene camera, perspective and orthographic.
  const main = scene.activeCamera();
  check('demo has a camera', main?.name === 'Main Camera', main?.name ?? 'none');
  const view = new Camera();
  renderer.device.pushErrorScope('validation');
  main.camera.applyTo(view, main.worldMatrix);
  renderer.render(scene, view, { time: 0.5 });
  main.camera.projection = 'orthographic';
  main.camera.applyTo(view, main.worldMatrix);
  renderer.render(scene, view, { time: 0.5 });
  main.camera.projection = 'perspective';
  const err = await renderer.device.popErrorScope();
  check('render through scene camera', !err, err?.message ?? '');
}

// ---- skies: an image sky (its GPU texture made here, as Node can't decode images), then the gradient for frame.png
{
  const { Texture } = engine;
  const device = renderer.device;
  const pano = device.createTexture({
    size: [64, 32], format: 'rgba8unorm-srgb', mipLevelCount: 7,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const px = new Uint8Array(64 * 32 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 37) % 256));
  device.queue.writeTexture({ texture: pano }, px, { bytesPerRow: 64 * 4 }, [64, 32]);
  const texture = new Texture({ width: 64, height: 32 } as ImageBitmap, 'pano');
  texture.gpu = pano;
  device.pushErrorScope('validation');
  Object.assign(scene.sky, { mode: 'image', texture, rotation: 90 });
  renderer.render(scene, camera, { time: 0.5 });
  scene.sky.mode = 'gradient';
  const err = await device.popErrorScope();
  check('image sky renders', !err, err?.message ?? '');
  check('the scene\'s sky is drawn', renderer.stats.drawCalls > 0);
}

// ---- material maps: normal, metallic-roughness, occlusion and emissive textures (GPU textures made here, as above).
// A cube of studs: metal studs on rough plastic, occluded around them, with glowing seams between the tiles. It stays in frame.png.
{
  const { Texture, Material, GameObject, createCube } = engine;
  const device = renderer.device;
  const N = 64, CELL = 16;
  const map = (name: string, linear: boolean, texel: (x: number, y: number) => number[]) => {
    const gpu = device.createTexture({
      size: [N, N], format: linear ? 'rgba8unorm' : 'rgba8unorm-srgb', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const px = new Uint8Array(N * N * 4);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) px.set(texel(x, y).map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255)), (y * N + x) * 4);
    device.queue.writeTexture({ texture: gpu }, px, { bytesPerRow: N * 4 }, [N, N]);
    const t = new Texture({ width: N, height: N } as ImageBitmap, name);
    if (linear) t.gpuLinear = gpu;
    else t.gpu = gpu;
    return t;
  };
  // Offset from the stud centre in -1…1 (y up, like the normal map's +Y), and distance.
  const stud = (x: number, y: number) => {
    const dx = ((x % CELL) + 0.5) / CELL * 2 - 1, dy = -(((y % CELL) + 0.5) / CELL * 2 - 1);
    return { dx, dy, r: Math.hypot(dx, dy) };
  };
  const normalTexture = map('studs-normal', true, (x, y) => {
    const { dx, dy, r } = stud(x, y);
    const n = r < 0.75 ? [dx * 0.8, dy * 0.8, Math.sqrt(Math.max(0, 1 - 0.64 * r * r))] : [0, 0, 1];
    return [n[0] * 0.5 + 0.5, n[1] * 0.5 + 0.5, n[2] * 0.5 + 0.5, 1];
  });
  const orm = map('studs-orm', true, (x, y) => {
    const { r } = stud(x, y);
    return r < 0.75 ? [1, 0.25, 1, 1] : [r > 0.9 ? 0.1 : 0.5, 0.8, 0, 1];
  });
  const emissiveTexture = map('studs-glow', false, (x, y) => (x % CELL === 0 || y % CELL === 0 ? [1, 1, 1, 1] : [0, 0, 0, 1]));
  const mat = new Material('Studs', { baseColor: [0.25, 0.3, 0.8, 1], metallic: 1, roughness: 1, emissive: [1, 0.35, 0.1] });
  Object.assign(mat, { normalTexture, metallicRoughnessTexture: orm, occlusionTexture: orm, emissiveTexture });
  const studs = new GameObject('Studs');
  studs.mesh = createCube(1);
  studs.material = mat;
  studs.transform.position = [-2.4, 0.5, 4.4];
  studs.transform.setEulerDeg(0, 30, 0);
  scene.add(studs);
  device.pushErrorScope('validation');
  renderer.render(scene, camera, { time: 0.5 });
  mat.normalTexture = null; // and without a normal map (the flag path)
  renderer.render(scene, camera, { time: 0.5 });
  mat.normalTexture = normalTexture;
  const err = await device.popErrorScope();
  check('material maps render', !err, err?.message ?? '');
}

// ---- 2D: Node has no OffscreenCanvas, so glyphs come from a stand-in rasterizer (a box per letter, a ring for 'O')
// that still goes through the distance field, atlas upload and SDF shader. The demo's world-space sign shows them.
{
  const { fontAtlas, draw2d, Shape2D, Text2D } = engine;
  fontAtlas.setRasterizer({
    glyph(ch: string, _font: unknown, px: number, pad: number) {
      const adv = 0.62 * px;
      if (ch === ' ') return { width: 0, height: 0, coverage: [], originX: 0, originY: 0, advance: adv };
      const w = Math.round(0.5 * px), h = Math.round(0.7 * px), W = w + pad * 2, H = h + pad * 2;
      const cov = new Float32Array(W * H);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const ring = ch === 'O' && x > w * 0.25 && x < w * 0.75 && y > h * 0.2 && y < h * 0.8;
        cov[(y + pad) * W + x + pad] = ring ? 0 : 1;
      }
      return { width: W, height: H, coverage: cov, originX: pad, originY: pad + h, advance: adv };
    },
    metrics: (_f: unknown, px: number) => ({ ascent: 0.8 * px, descent: 0.2 * px }),
  });
  const hud = new GameObject('HUD');
  hud.attachComponent(new Shape2D({ space: 'screen', anchor: 'top-left', width: 220, height: 56, cornerRadius: 10, fillColor: [0, 0, 0, 0.55], strokeWidth: 2, strokeColor: [0.13, 0.83, 0.93, 1] }));
  hud.transform.position = [126, -44, 0];
  const label = new GameObject('Label');
  label.attachComponent(new Text2D({ space: 'screen', anchor: 'top-left', text: 'SCORE O', fontSize: 28, outlineWidth: 3, order: 1 }));
  label.transform.position = [126, -44, 0];
  scene.add(hud);
  scene.add(label);
  // Immediate mode on top: a star polygon and a line.
  const star: [number, number][] = [];
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5, r = i % 2 ? 18 : 40;
    star.push([W - 70 + Math.cos(a) * r, 70 + Math.sin(a) * r]);
  }
  draw2d.polygon(star, { fill: '#ffcc33', stroke: '#000', strokeWidth: 2 });
  draw2d.line(W - 140, 130, W - 10, 130, '#ff4466', 4);
  draw2d.text('draw2d', W - 75, 140, { size: 18, align: 'center', color: '#ffffff' });
}

// ---- 2D images: a red | green image (its GPU texture made here, as Node can't decode images) as a screen-space
// Image2D, and its red half through draw2d between two texts, so the atlas is bound again after it.
const IMAGE_AT = { x: 60, y: 150, size: 64 }, DRAWN_AT = { x: 10, y: 190, w: 40, h: 20 };
{
  const { Texture, Image2D, draw2d } = engine;
  const device = renderer.device;
  const N = 16;
  const gpu = device.createTexture({ size: [N, N], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const px = new Uint8Array(N * N * 4);
  for (let i = 0; i < N * N; i++) px.set(i % N < N / 2 ? [255, 0, 0, 255] : [0, 255, 0, 255], i * 4);
  device.queue.writeTexture({ texture: gpu }, px, { bytesPerRow: N * 4 }, [N, N]);
  const texture = new Texture({ width: N, height: N } as ImageBitmap, 'red-green');
  texture.gpuLinear = gpu;
  const picture = new GameObject('Picture');
  picture.attachComponent(new Image2D({ space: 'screen', anchor: 'top-left', texture, width: IMAGE_AT.size, height: IMAGE_AT.size }));
  picture.transform.position = [IMAGE_AT.x, -IMAGE_AT.y, 0];
  scene.add(picture);
  draw2d.image(texture, DRAWN_AT.x, DRAWN_AT.y, DRAWN_AT.w, DRAWN_AT.h, { region: [0, 0, 0.5, 1] });
  draw2d.text('after', DRAWN_AT.x, DRAWN_AT.y + 24, { size: 14 });
}

// ---- 2D layers: concentric squares, green in Background (with a high order), blue from draw2d.layer('Foreground')
// and red in UI, so red is in the middle, then blue, then green; and a parent whose shape was added after its
// child's, which still draws under it (the hierarchy, not the order they were added).
const LAYERS_AT = { x: 124, y: 150 }, CHILD_AT = { x: 124, y: 196 };
{
  const { Shape2D, draw2d } = engine;
  const square = (name: string, at: { x: number; y: number }, size: number, color: number[], layer: string, order = 0) => {
    const o = new GameObject(name);
    o.attachComponent(new Shape2D({ space: 'screen', anchor: 'top-left', width: size, height: size, fillColor: color as [number, number, number, number], layer, order }));
    o.transform.position = [at.x, -at.y, 0];
    return o;
  };
  scene.add(square('Front', LAYERS_AT, 12, [1, 0, 0, 1], 'UI'));
  scene.add(square('Back', LAYERS_AT, 36, [0, 1, 0, 1], 'Background', 9));
  draw2d.layer('Foreground').rect(LAYERS_AT.x - 12, LAYERS_AT.y - 12, 24, 24, { fill: '#0000ff' });
  const parent = new GameObject('Parent');
  parent.transform.position = [CHILD_AT.x, -CHILD_AT.y, 0];
  parent.add(square('Child', { x: 0, y: 0 }, 12, [1, 1, 0, 1], 'Default'));
  scene.add(parent);
  parent.attachComponent(new Shape2D({ space: 'screen', anchor: 'top-left', width: 28, height: 28, fillColor: [1, 0, 1, 1] }));
}

// ---- masks: a 20-pixel Mask2D cuts its child, a 40-pixel cyan square, to its own size.
const MASK_AT = { x: 170, y: 150 };
{
  const { Shape2D, Mask2D } = engine;
  const area = new GameObject('Mask');
  area.attachComponent(new Mask2D({ space: 'screen', anchor: 'top-left', width: 20, height: 20 }));
  area.transform.position = [MASK_AT.x, -MASK_AT.y, 0];
  area.add(new GameObject('Masked')).attachComponent(new Shape2D({ space: 'screen', anchor: 'top-left', width: 40, height: 40, fillColor: [0, 1, 1, 1] }));
  scene.add(area);
}

renderer.device.pushErrorScope('validation');
const stats = renderer.render(scene, camera, { grid: true, overlay, time: 0.5, draw2d: engine.draw2d });
const validation = await renderer.device.popErrorScope();
check('render validation', !validation, validation?.message ?? '');
check('render stats', stats.drawCalls > 10 && stats.lights >= 7 && stats.shadowCasters > 0, JSON.stringify(stats));
check('2D elements drawn (masks draw nothing)', stats.elements2D === 10, String(stats.elements2D));

// ---- read back
const bytesPerRow = Math.ceil((W * 4) / 256) * 256;
const buf = renderer.device.createBuffer({ size: bytesPerRow * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
const enc = renderer.device.createCommandEncoder();
enc.copyTextureToBuffer({ texture: current! }, { buffer: buf, bytesPerRow }, [W, H]);
renderer.device.queue.submit([enc.finish()]);
await buf.mapAsync(GPUMapMode.READ);
const src = new Uint8Array(buf.getMappedRange());
const bgra = (fakeContext as any).format === 'bgra8unorm';
const raw = Buffer.alloc((W * 4 + 1) * H);
let lit = 0;
for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0;
  for (let x = 0; x < W; x++) {
    const s = y * bytesPerRow + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
    raw[d] = src[s + (bgra ? 2 : 0)];
    raw[d + 1] = src[s + 1];
    raw[d + 2] = src[s + (bgra ? 0 : 2)];
    raw[d + 3] = 255;
    if (src[s] + src[s + 1] + src[s + 2] > 120) lit++;
  }
}
check('frame has content', lit > W * H * 0.05, `${((lit / (W * H)) * 100).toFixed(1)}% bright pixels`);
{
  // The top middle of the frame is sky near the horizon: a bright blue-gray, not the dark flat background.
  const s = 3 * bytesPerRow + (W >> 1) * 4;
  const [r, b] = bgra ? [src[s + 2], src[s]] : [src[s], src[s + 2]];
  check('gradient sky fills the background', b > 100 && b > r, `r=${r} b=${b}`);
}
{
  // Image texels are display colors, drawn as is: pure red and green, no tone mapping.
  const rgb = (x: number, y: number) => {
    const s = y * bytesPerRow + x * 4;
    return bgra ? [src[s + 2], src[s + 1], src[s]] : [src[s], src[s + 1], src[s + 2]];
  };
  const left = rgb(IMAGE_AT.x - 16, IMAGE_AT.y), right = rgb(IMAGE_AT.x + 16, IMAGE_AT.y);
  check('Image2D shows its image', left[0] > 240 && left[1] < 15 && right[1] > 240 && right[0] < 15, `left=${left} right=${right}`);
  const drawn = rgb(DRAWN_AT.x + DRAWN_AT.w - 4, DRAWN_AT.y + DRAWN_AT.h / 2);
  check('draw2d.image shows its region', drawn[0] > 240 && drawn[1] < 15, `${drawn}`);
}
{
  const rgb = (x: number, y: number) => {
    const s = y * bytesPerRow + x * 4;
    return bgra ? [src[s + 2], src[s + 1], src[s]] : [src[s], src[s + 1], src[s + 2]];
  };
  const is = (c: number[], want: number[]) => c.every((v, i) => Math.abs(v - want[i] * 255) < 16);
  const mid = rgb(LAYERS_AT.x, LAYERS_AT.y), between = rgb(LAYERS_AT.x + 9, LAYERS_AT.y), out = rgb(LAYERS_AT.x + 15, LAYERS_AT.y);
  check('2D layers: UI over a draw2d layer over Background', is(mid, [1, 0, 0]) && is(between, [0, 0, 1]) && is(out, [0, 1, 0]), `${mid} | ${between} | ${out}`);
  const child = rgb(CHILD_AT.x, CHILD_AT.y), parentEdge = rgb(CHILD_AT.x + 11, CHILD_AT.y);
  check('2D: a child draws over its parent', is(child, [1, 1, 0]) && is(parentEdge, [1, 0, 1]), `${child} | ${parentEdge}`);
  const masked = rgb(MASK_AT.x + 7, MASK_AT.y), cut = rgb(MASK_AT.x + 15, MASK_AT.y);
  check('2D: a mask cuts its child to its rectangle', is(masked, [0, 1, 1]) && !is(cut, [0, 1, 1]), `${masked} | ${cut}`);
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (b: Buffer) => {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (t: string, data: Buffer) => {
  const l = Buffer.alloc(4); l.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(t), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([l, td, c]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
writeFileSync(`${OUT}/frame.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));

// ---- quality tiers: the same frame at medium and low (a smaller canvas, new shadow maps, fewer cascades, no bloom),
// then back at high, where the frame is as before.
{
  const { quality, QUALITY_PRESETS } = engine;
  const sizes: string[] = [];
  renderer.device.pushErrorScope('validation');
  for (const tier of ['medium', 'low', 'high'] as const) {
    quality.set(tier);
    const s = renderer.render(scene, camera, { grid: true, overlay, time: 0.5, draw2d: engine.draw2d });
    sizes.push(`${tier} ${renderer.width}×${renderer.height} ${s.drawCalls > 10 ? 'drawn' : 'empty'}`);
  }
  const err = await renderer.device.popErrorScope();
  const expected = (['medium', 'low', 'high'] as const).map((t) => `${t} ${Math.floor(W * QUALITY_PRESETS[t].renderScale)}×${Math.floor(H * QUALITY_PRESETS[t].renderScale)} drawn`);
  check('quality tiers render at their scale, and back at high', !err && sizes.join() === expected.join(), err?.message ?? sizes.join(', '));
}

// ---- mesh pipeline variants: every variant builds; alpha-tested materials cast shadows with holes.
// A quad with a checkerboard alpha (its GPU texture made here, as Node can't decode images) hangs over the ground
// under a sun shining straight down; the camera looks from below the quad's height, so the shadow's checker pattern
// is in plain view. Saved as alpha-shadow.png.
{
  const { Material, Light, Texture, createPlane } = engine;
  const device = renderer.device;
  const keys = renderer.meshVariantKeys();
  device.pushErrorScope('validation');
  for (const key of keys) renderer.meshPipelines.get(key);
  const variantErr = await device.popErrorScope();
  check('every mesh pipeline variant builds', !variantErr && keys.every((k: any) => renderer.meshPipelines.has(k)), variantErr?.message ?? `${keys.length} variants`);

  const N = 8; // checker cells per side
  const checkerTex = device.createTexture({ size: [N, N], format: 'rgba8unorm-srgb', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const cells = new Uint8Array(N * N * 4);
  for (let i = 0; i < N * N; i++) cells.set([255, 255, 255, ((i % N) + Math.floor(i / N)) % 2 ? 255 : 0], i * 4);
  device.queue.writeTexture({ texture: checkerTex }, cells, { bytesPerRow: N * 4 }, [N, N]);
  const checker = new Texture({ width: N, height: N } as ImageBitmap, 'checker');
  checker.gpu = checkerTex;

  const s = new Scene();
  // One cascade, so each caster is drawn into the shadow map once.
  s.shadowDistance = 12;
  s.shadowCascades = 1;
  const ground = new GameObject('Ground');
  ground.mesh = createPlane(12);
  ground.material = new Material('ground', { baseColor: [0.8, 0.8, 0.8, 1], roughness: 0.9 });
  ground.castShadows = false;
  const fence = new GameObject('Fence');
  fence.mesh = createPlane(4);
  fence.material = Object.assign(new Material('fence', { baseColor: [0.9, 0.5, 0.2, 1], doubleSided: true }), { baseColorTexture: checker, alphaCutoff: 0.5 });
  fence.transform.position = [0, 1.5, 0];
  const sun = new GameObject('Sun');
  sun.light = new Light('directional', [1, 1, 1], 3);
  sun.light.castShadows = true;
  sun.transform.rotation = quat.lookRotation([0, -1, 0]);
  s.add(ground);
  s.add(fence);
  s.add(sun);
  s.updateMatrices();
  const cam = new Camera();
  cam.position = [0, 0.9, 6.5];
  cam.target = [0, 0, -0.5];
  cam.aspect = W / H;

  const bpr = Math.ceil((W * 4) / 256) * 256;
  const readFrame = async () => {
    const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(out.getMappedRange()).slice();
    out.destroy();
    return px;
  };
  // Brightness of the ground under the middle of each checker cell (the border cells left out: shadow filtering).
  // Plane UVs run at half the world size, so the 4 m quad shows the checker twice: cells of 2 / N m.
  const cell = 2 / N, count = Math.round(4 / cell);
  const groundUnderCells = (px: Uint8Array) => {
    const out: number[] = [];
    const vp = cam.viewProjection();
    for (let i = 1; i < count - 1; i++) {
      for (let j = 1; j < count - 1; j++) {
        const p = cam.worldToScreen([-2 + (i + 0.5) * cell, 0, -2 + (j + 0.5) * cell], W, H, vp)!;
        const o = Math.round(p[1]) * bpr + Math.round(p[0]) * 4;
        out.push(px[o] + px[o + 1] + px[o + 2]);
      }
    }
    return out;
  };
  device.pushErrorScope('validation');
  const stats = renderer.render(s, cam, { time: 0 });
  const alphaErr = await device.popErrorScope();
  const masked = groundUnderCells(await readFrame());
  const maskedPx = await readFrame();
  fence.material.alphaCutoff = 0; // the opaque variant: a solid shadow
  renderer.render(s, cam, { time: 0 });
  const solid = groundUnderCells(await readFrame());
  const lo = Math.min(...solid), hi = Math.max(...masked);
  const lit = (v: number[]) => v.filter((x) => x > (lo + hi) / 2).length;
  check('alpha-tested shadows render', !alphaErr && stats.shadowCasters === 1, alphaErr?.message ?? JSON.stringify(stats));
  check('an alpha-tested caster\'s shadow has holes', hi - lo > 90 && Math.abs(lit(masked) / masked.length - 0.5) < 0.1,
    `${lit(masked)} of ${masked.length} cells lit, range ${lo}..${hi}`);
  check('with no alpha cutoff the shadow is solid', lit(solid) === 0, `${lit(solid)} of ${solid.length} cells lit`);

  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
      raw[d] = maskedPx[o + (bgra ? 2 : 0)];
      raw[d + 1] = maskedPx[o + 1];
      raw[d + 2] = maskedPx[o + (bgra ? 0 : 2)];
      raw[d + 3] = 255;
    }
  }
  writeFileSync(`${OUT}/alpha-shadow.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// ---- skinning: a tentacle bent by its skeleton is drawn where its bones carry it (in the main pass, with TAA's motion
// vectors, and into the shadow map). Saved as skinned.png.
{
  const { Material, Light, Animator, createPlane } = engine;
  const device = renderer.device;
  const s = new Scene();
  s.background = [0, 0, 0];
  s.shadowCascades = 1;
  const ground = new GameObject('Ground');
  ground.mesh = createPlane(20);
  ground.material = new Material('ground', { baseColor: [0.3, 0.3, 0.3, 1], roughness: 1 });
  s.add(ground);
  const sun = new GameObject('Sun');
  sun.light = new Light('directional', [1, 1, 1], 2);
  sun.light.castShadows = true;
  sun.transform.rotation = quat.lookRotation([0.3, -1, -0.4]);
  s.add(sun);
  const bytes = readFileSync(ROOT + '/public/models/tentacle.glb');
  const tentacle = await loadGLTF(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), 'tentacle', resolver(ROOT + '/public/models'));
  s.add(tentacle);
  const body = tentacle.find('Body')!;
  body.material = new Material('glow', { baseColor: [1, 1, 1, 1], unlit: true });
  const bones = [0, 1, 2, 3].map((j) => tentacle.find(`Armature/${['Bone0', 'Bone1', 'Bone2', 'Bone3'].slice(0, j + 1).join('/')}`)!);
  check('the tentacle loads with its skin and clips', !!body.mesh?.skin && body.mesh.skin.jointCount === 4 && tentacle.getComponent(Animator)?.clips.length === 3);
  const cam = new Camera();
  cam.position = [0, 1.2, 6];
  cam.target = [0, 1.2, 0];
  cam.aspect = W / H;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const readFrame = async () => {
    const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(out.getMappedRange()).slice();
    out.destroy();
    return px;
  };
  const brightAt = (px: Uint8Array, p: number[]) => {
    const [x, y] = cam.worldToScreen(p as [number, number, number], W, H)!;
    const o = Math.round(y) * bpr + Math.round(x) * 4;
    return px[o] + px[o + 1] + px[o + 2] > 600;
  };
  // Where the tip's axis is, 0.4 above the last joint (the tip itself is 0.03 wide).
  const tip = () => vec3.transformPoint(bones[3].worldMatrix, [0, 0.35, 0]);
  const draw = async () => {
    s.updateMatrices();
    device.pushErrorScope('validation');
    const stats = renderer.render(s, cam, { time: 0 });
    const err = await device.popErrorScope();
    return { stats, err, px: await readFrame() };
  };
  const rest = tip();
  const straight = await draw();
  check('a skinned mesh renders', !straight.err && straight.stats.instances === 2 && straight.stats.shadowCasters >= 1, straight.err?.message ?? JSON.stringify(straight.stats));
  check('in the bind pose it stands straight up', brightAt(straight.px, rest) && brightAt(straight.px, [0, 0.8, 0]));
  // Bend each joint 25° toward +x: the tip swings out to the right.
  for (const b of bones.slice(1)) b.transform.rotation = quat.fromAxisAngle([0, 0, 1], (-25 * Math.PI) / 180);
  const bentTip = tip();
  const bent = await draw();
  check('bent by its joints, the tip is where the last joint carries it', !bent.err && brightAt(bent.px, bentTip) && !brightAt(bent.px, rest),
    `tip ${bentTip.map((v: number) => v.toFixed(2))}`);
  // Moving the object that draws the mesh doesn't move it (glTF: the joints alone place a skinned mesh).
  body.transform.position = [-3, 0, 0];
  const moved = await draw();
  check('a skinned mesh follows its joints, not its own transform', !moved.err && brightAt(moved.px, bentTip));
  body.transform.position = [0, 0, 0];
  // Temporal antialiasing: the previous frame's palette goes in too (motion vectors). A few frames to settle.
  s.post.antialiasing = 'taa';
  let taaErr: any = null;
  for (let i = 0; i < 6; i++) {
    bones[0].transform.position = [0.02 * i, 0, 0];
    const f = await draw();
    taaErr ??= f.err;
    if (i === 5) check('skinned meshes render with TAA', !taaErr && brightAt(f.px, tip()), taaErr?.message ?? '');
  }
  s.post.antialiasing = 'msaa';
  const png = await draw();
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
      raw[d] = png.px[o + (bgra ? 2 : 0)];
      raw[d + 1] = png.px[o + 1];
      raw[d + 2] = png.px[o + (bgra ? 0 : 2)];
      raw[d + 3] = 255;
    }
  }
  writeFileSync(`${OUT}/skinned.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// ---- morph targets: the blob squashed and spiked by its weights, and a skinned tentacle given a target that moves it
// sideways (morphing before skinning), in the main pass, the shadow map and with TAA. Saved as morph.png.
{
  const { Material, Light, MorphTargets, MeshRenderer, createPlane } = engine;
  const device = renderer.device;
  const s = new Scene();
  s.background = [0, 0, 0];
  s.shadowCascades = 1;
  const ground = new GameObject('Ground');
  ground.mesh = createPlane(20);
  ground.material = new Material('ground', { baseColor: [0.3, 0.3, 0.3, 1], roughness: 1 });
  s.add(ground);
  const sun = new GameObject('Sun');
  sun.light = new Light('directional', [1, 1, 1], 2);
  sun.light.castShadows = true;
  sun.transform.rotation = quat.lookRotation([0.3, -1, -0.4]);
  s.add(sun);
  const load = async (file: string) => {
    const bytes = readFileSync(ROOT + '/public/models/' + file);
    return loadGLTF(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), file, resolver(ROOT + '/public/models'));
  };
  const blob = await load('blob.glb');
  blob.transform.position = [-1.2, 0, 0];
  s.add(blob);
  const glow = new Material('glow', { baseColor: [1, 1, 1, 1], unlit: true });
  const body = blob.find('Body/Body [0]')!;
  body.material = glow;
  const weights = body.getComponent(MeshRenderer)!.morphWeights;
  const tentacle = await load('tentacle.glb');
  tentacle.transform.position = [1.2, 0, 0];
  s.add(tentacle);
  const arm = tentacle.find('Body')!;
  arm.material = glow;
  // Every vertex 0.6 to the right: a copy of the mesh with one target, so the shared sample stays as loaded.
  const mesh = arm.mesh!;
  const moved = Object.assign(Object.create(Object.getPrototypeOf(mesh)), mesh, { gpu: null });
  moved.morph = new MorphTargets(['Right'], [Float32Array.from({ length: mesh.vertexCount * 3 }, (_, i) => (i % 3 === 0 ? 0.6 : 0))], [null], mesh.vertexCount);
  arm.mesh = moved;
  const armRenderer = arm.getComponent(MeshRenderer)!;

  const cam = new Camera();
  cam.position = [0, 0.8, 6];
  cam.target = [0, 0.8, 0];
  cam.aspect = W / H;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const readFrame = async () => {
    const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(out.getMappedRange()).slice();
    out.destroy();
    return px;
  };
  const brightAt = (px: Uint8Array, p: number[]) => {
    const [x, y] = cam.worldToScreen(p as [number, number, number], W, H)!;
    const o = Math.round(y) * bpr + Math.round(x) * 4;
    return px[o] + px[o + 1] + px[o + 2] > 600;
  };
  const draw = async () => {
    s.updateMatrices();
    device.pushErrorScope('validation');
    const stats = renderer.render(s, cam, { time: 0 });
    const err = await device.popErrorScope();
    return { stats, err, px: await readFrame() };
  };
  // The blob's top is at 1 (center 0.5, radius 0.5); its node starts at Squash 0.25.
  weights[0] = weights[1] = 0;
  armRenderer.morphWeights[0] = 0;
  const rest = await draw();
  check('morph target meshes render', !rest.err && rest.stats.shadowCasters >= 3, rest.err?.message ?? JSON.stringify(rest.stats));
  check('with zero weights the blob is round and the tentacle in place', brightAt(rest.px, [-1.2, 0.95, 0]) && !brightAt(rest.px, [-1.2 - 0.55, 0.38, 0]) && brightAt(rest.px, [1.2, 1, 0]) && !brightAt(rest.px, [1.8, 1, 0]));
  weights[0] = 1;
  armRenderer.morphWeights[0] = 1;
  const squashed = await draw();
  check('Squash at 1 halves the blob\'s height', !squashed.err && !brightAt(squashed.px, [-1.2, 0.9, 0]) && brightAt(squashed.px, [-1.2, 0.6, 0]) && brightAt(squashed.px, [-1.2 - 0.55, 0.38, 0]));
  check('a skinned mesh morphs before its joints move it', brightAt(squashed.px, [1.8, 1, 0]) && !brightAt(squashed.px, [1.2, 1.4, 0]));
  weights[0] = 0;
  weights[1] = 1;
  s.post.antialiasing = 'taa';
  let taaErr: any = null;
  for (let i = 0; i < 6; i++) {
    weights[1] = 1 - i * 0.1;
    const f = await draw();
    taaErr ??= f.err;
  }
  check('morphing renders with TAA (the previous weights for motion vectors)', !taaErr, taaErr?.message ?? '');
  s.post.antialiasing = 'msaa';
  weights[1] = 1;
  const png = await draw();
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
      raw[d] = png.px[o + (bgra ? 2 : 0)];
      raw[d + 1] = png.px[o + 1];
      raw[d + 2] = png.px[o + (bgra ? 0 : 2)];
      raw[d + 3] = 255;
    }
  }
  writeFileSync(`${OUT}/morph.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// ---- culling and instancing: cubes that look alike draw as one batch, each at its own place; the ones outside
// the view (or the shadow map) are left out, and that changes nothing on screen.
{
  const { Material, Light, createCube, createPlane } = engine;
  const device = renderer.device;
  const s = new Scene();
  s.shadowDistance = 20;
  s.shadowCascades = 1;
  s.background = [0, 0, 0];
  const ground = new GameObject('Ground');
  ground.mesh = createPlane(30);
  ground.material = new Material('ground', { baseColor: [0.02, 0.02, 0.02, 1], roughness: 1 });
  ground.castShadows = false;
  s.add(ground);
  const sun = new GameObject('Sun');
  sun.light = new Light('directional', [1, 1, 1], 1);
  sun.light.castShadows = true;
  sun.transform.rotation = quat.lookRotation([0, -1, 0]);
  s.add(sun);
  const mesh = createCube(0.6);
  const cube = (name: string, x: number, z: number) => {
    const o = new GameObject(name);
    o.mesh = mesh;
    // A material of its own, like a duplicated object has: they batch because they look the same.
    o.material = new Material(name, { baseColor: [1, 1, 1, 1], unlit: true });
    o.transform.position = [x, 0.5, z];
    s.add(o);
    return o;
  };
  const xs = [-3, -1.5, 0, 1.5, 3];
  xs.forEach((x, i) => cube(`Seen ${i}`, x, 0));
  cube('Behind', 0, 30); // behind the camera, outside the cascade's box
  cube('Left', -60, 0);
  cube('Right', 60, 0);
  const red = cube('Red', 0, -2.5);
  red.material!.baseColor = [1, 0, 0, 1];
  s.updateMatrices();
  const cam = new Camera();
  cam.position = [0, 3, 9];
  cam.target = [0, 0.5, 0];
  cam.aspect = W / H;

  const bpr = Math.ceil((W * 4) / 256) * 256;
  const readFrame = async () => {
    const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(out.getMappedRange()).slice();
    out.destroy();
    return px;
  };
  const at = (px: Uint8Array, p: [number, number, number]) => {
    const [x, y] = cam.worldToScreen(p, W, H)!;
    const o = Math.round(y) * bpr + Math.round(x) * 4;
    return px[o] + px[o + 1] + px[o + 2];
  };

  device.pushErrorScope('validation');
  const culled = { ...renderer.render(s, cam, { time: 0 }) };
  const culledPx = await readFrame();
  renderer.frustumCulling = false;
  const all = { ...renderer.render(s, cam, { time: 0 }) };
  const allPx = await readFrame();
  renderer.frustumCulling = true;
  const err = await device.popErrorScope();

  // Ground, the white cubes, the red one.
  check('look-alike meshes draw as one instanced batch', !err && culled.drawCalls === 3 && culled.instances === 7,
    err?.message ?? JSON.stringify(culled));
  check('meshes outside the view are culled', culled.culled === 3 && all.culled === 0 && all.instances === 10 && all.drawCalls === 3,
    `${JSON.stringify(culled)} / ${JSON.stringify(all)}`);
  check('shadow casters outside the shadow map are culled', culled.shadowCasters === 6 && all.shadowCasters === 9,
    `${culled.shadowCasters} / ${all.shadowCasters}`);
  const centers = xs.map((x) => at(culledPx, [x, 0.5, 0]));
  const gaps = [-2.25, -0.75, 0.75, 2.25].map((x) => at(culledPx, [x, 0.5, 0]));
  check('every instance is drawn at its own transform', Math.min(...centers) > 600 && Math.max(...gaps) < 150,
    `cubes ${centers.join()} gaps ${gaps.join()}`);
  let differing = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W * 4; x++) if (culledPx[y * bpr + x] !== allPx[y * bpr + x]) differing++;
  check('culling leaves the frame unchanged', differing === 0, `${differing} differing bytes`);
}

// ---- transparency: blended materials are drawn after the opaque ones, back to front, whatever the scene's order.
// Unlit panes in front of a white wall and of the empty background.
{
  const { Material, createPlane } = engine;
  const device = renderer.device;
  const upright = quat.fromEulerDeg(90, 0, 0);
  const build = (order: string[]) => {
    const s = new Scene();
    s.background = [0, 0, 1];
    const make: Record<string, () => void> = {
      wall: () => pane('Wall', new Material('wall', { baseColor: [1, 1, 1, 1], unlit: true }), -1.5, -2, 3),
      red: () => pane('Red', new Material('red', { baseColor: [1, 0, 0, 0.5], unlit: true, blend: 'alpha' }), 0, 0, 6),
      green: () => pane('Green', new Material('green', { baseColor: [0, 1, 0, 0.5], unlit: true, blend: 'alpha' }), 0, 1, 2),
      glow: () => pane('Glow', new Material('glow', { baseColor: [0, 0.2, 0, 1], unlit: true, blend: 'additive' }), -1.5, 2, 1),
    };
    const pane = (name: string, material: any, x: number, z: number, size: number) => {
      const o = new GameObject(name);
      o.mesh = createPlane(size);
      o.material = material;
      o.material.doubleSided = true;
      o.transform.position = [x, 0, z];
      o.transform.rotation = upright;
      s.add(o);
    };
    for (const name of order) make[name]();
    s.updateMatrices();
    return s;
  };
  const cam = new Camera();
  cam.position = [0, 0, 10];
  cam.target = [0, 0, 0];
  cam.aspect = W / H;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const readFrame = async () => {
    const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(out.getMappedRange()).slice();
    out.destroy();
    return px;
  };
  const rgb = (px: Uint8Array, p: [number, number, number]) => {
    const [x, y] = cam.worldToScreen(p, W, H)!;
    const o = Math.round(y) * bpr + Math.round(x) * 4;
    return [px[o + (bgra ? 2 : 0)], px[o + 1], px[o + (bgra ? 0 : 2)]];
  };
  device.pushErrorScope('validation');
  const stats = { ...renderer.render(build(['wall', 'red', 'green', 'glow']), cam, { time: 0 }) };
  const a = await readFrame();
  renderer.render(build(['glow', 'green', 'red', 'wall']), cam, { time: 0 });
  const b = await readFrame();
  const err = await device.popErrorScope();
  check('blended meshes render', !err && stats.drawCalls === 4, err?.message ?? JSON.stringify(stats));
  let differing = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W * 4; x++) if (a[y * bpr + x] !== b[y * bpr + x]) differing++;
  check('the scene\'s order doesn\'t change a blended frame', differing === 0, `${differing} differing bytes`);
  const overWall = rgb(a, [-1.5, 1.2, 0]), overBoth = rgb(a, [-0.5, 0.5, 0]), overNothing = rgb(a, [2.4, 2.4, 0]);
  const redOverWall = rgb(a, [-2.2, -1.2, 0]), glow = rgb(a, [-1.5, 0, 2]);
  // Unlit colors are tone mapped like everything else: linear 1 shows as about 231, 0.5 as about 205.
  check('a half-transparent pane lets the wall behind it through', redOverWall[0] > 220 && redOverWall[1] > 120 && redOverWall[1] < redOverWall[0] - 10 && redOverWall[1] === redOverWall[2],
    redOverWall.join());
  check('the nearer pane is blended last', overBoth[1] > overBoth[0] && overBoth[0] > 60, overBoth.join());
  check('over nothing, a pane blends with the background', overNothing[0] > 100 && overNothing[1] < 5 && overNothing[2] > 100 && overNothing[2] < 160, overNothing.join());
  check('additive materials only add light', glow[1] > overWall[1] - 1 && glow[0] >= redOverWall[0] - 1, `${glow.join()} over ${overWall.join()}`);
}

// ---- cascaded shadows: posts at growing distances under a slanted sun each cast a shadow toward the camera's side,
// one post per cascade; past the shadow distance there are none. Saved as cascades.png.
{
  const { Material, Light, createCube, createPlane } = engine;
  const device = renderer.device;
  const s = new Scene();
  s.background = [0, 0, 0];
  s.ambientIntensity = 0.05;
  s.shadowDistance = 70;
  const ground = new GameObject('Ground');
  ground.mesh = createPlane(300);
  ground.material = new Material('ground', { baseColor: [0.6, 0.6, 0.6, 1], roughness: 1 });
  ground.castShadows = false;
  s.add(ground);
  const sun = new GameObject('Sun');
  sun.light = new Light('directional', [1, 1, 1], 3);
  sun.light.castShadows = true;
  // Travelling toward -x and down: a post 2 m tall shades the ground up to 1 m past its -x side.
  sun.transform.rotation = quat.lookRotation(vec3.normalize([-0.5, -1, 0]));
  s.add(sun);
  const post = createCube(1);
  // View depths of about 3.6, 7.6, 16.5 and 27 m: one per cascade (they end near 4.6, 10, 21 and 70 m).
  const distances = [1, 5, 14, 25];
  distances.forEach((d, i) => {
    const o = new GameObject(`Post ${i}`);
    o.mesh = post;
    o.material = new Material('post', { baseColor: [0.6, 0.6, 0.6, 1] });
    o.transform.position = [0, 1, 8 - d];
    o.transform.scale = [1, 2, 1];
    s.add(o);
  });
  s.updateMatrices();
  // Low, wide and off to the shaded side, so the nearest shadow is in view and no post hides another's.
  const cam = new Camera();
  cam.position = [-4, 3, 10];
  cam.target = [0, 0, -20];
  cam.fovDeg = 90;
  cam.aspect = W / H;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const px = new Uint8Array(bpr * H);
  const readInto = async (into: Uint8Array) => {
    const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    into.set(new Uint8Array(out.getMappedRange()));
    out.destroy();
  };
  device.pushErrorScope('validation');
  const stats = { ...renderer.render(s, cam, { time: 0 }) };
  await readInto(px);
  const err = await device.popErrorScope();
  const lum = (p: [number, number, number]) => {
    const [x, y] = cam.worldToScreen(p, W, H)!;
    if (x < 0 || y < 0 || x >= W || y >= H) return -1;
    const o = Math.round(y) * bpr + Math.round(x) * 4;
    return px[o] + px[o + 1] + px[o + 2];
  };
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
      raw[d] = px[o + (bgra ? 2 : 0)];
      raw[d + 1] = px[o + 1];
      raw[d + 2] = px[o + (bgra ? 0 : 2)];
      raw[d + 3] = 255;
    }
  }
  writeFileSync(`${OUT}/cascades.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
  // Per post: the ground in its shadow, half a metre past its -x side, and the lit ground a metre and a half behind.
  const shading = () => distances.map((d) => [lum([-1, 0, 8 - d]), lum([-1, 0, 6.5 - d])]);
  const pairs = shading();
  check('cascaded shadows render', !err && stats.shadowCasters >= 4, err?.message ?? JSON.stringify(stats));
  check('every post within the shadow distance casts a shadow, in each cascade',
    pairs.every(([shade, lit]) => shade >= 0 && shade < lit * 0.6), pairs.map((p) => p.join('/')).join(' '));
  s.shadowDistance = 10;
  renderer.render(s, cam, { time: 0 });
  await readInto(px);
  const near = shading();
  check('past the shadow distance there are none', near[1][0] < near[1][1] * 0.6 && near[2][0] > near[2][1] * 0.9 && near[3][0] > near[3][1] * 0.9,
    near.map((p) => p.join('/')).join(' '));
  s.shadowDistance = 70;
  s.shadowCascades = 1;
  const one = { ...renderer.render(s, cam, { time: 0 }) };
  check('fewer cascades, fewer shadow casters drawn', one.shadowCasters < stats.shadowCasters, `${one.shadowCasters} < ${stats.shadowCasters}`);
}

// ---- point and spot light shadows: a light beside a block shades the ground behind it; the ground as far from the
// light on its other side is lit. Saved as light-shadows.png (the spot light's frame).
{
  const { Material, Light, createCube, createPlane } = engine;
  const device = renderer.device;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const cam = new Camera();
  cam.position = [0, 12, 9];
  cam.target = [0, 0, 0];
  cam.aspect = W / H;
  const px = new Uint8Array(bpr * H);
  const readInto = async () => {
    const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    px.set(new Uint8Array(out.getMappedRange()));
    out.destroy();
  };
  const lum = (p: [number, number, number]) => {
    const [x, y] = cam.worldToScreen(p, W, H)!;
    const o = Math.round(y) * bpr + Math.round(x) * 4;
    return px[o] + px[o + 1] + px[o + 2];
  };
  // The light at x = 0, 3 m up; a block 2 m tall from x = 1 to 2 shades the ground from x = 2 to 4.
  const build = (type: 'point' | 'spot', castShadows: boolean) => {
    const s = new Scene();
    s.background = [0, 0, 0];
    s.ambientIntensity = 0;
    const ground = new GameObject('Ground');
    ground.mesh = createPlane(20);
    ground.material = new Material('ground', { baseColor: [0.7, 0.7, 0.7, 1], roughness: 1 });
    ground.castShadows = false;
    s.add(ground);
    const block = new GameObject('Block');
    block.mesh = createCube(1);
    block.material = new Material('block', { baseColor: [0.7, 0.7, 0.7, 1] });
    block.transform.position = [1.5, 1, 0];
    block.transform.scale = [1, 2, 1];
    s.add(block);
    const lamp = new GameObject('Lamp');
    lamp.light = new Light(type, [1, 1, 1], 60);
    lamp.light.range = 15;
    lamp.light.outerAngle = 70;
    lamp.light.innerAngle = 60;
    lamp.light.castShadows = castShadows;
    lamp.transform.position = [0, 3, 0];
    lamp.transform.rotation = quat.lookRotation([0, -1, 0]);
    s.add(lamp);
    s.updateMatrices();
    return s;
  };
  device.pushErrorScope('validation');
  const results: Record<string, number[]> = {};
  let spotStats: any = null;
  for (const type of ['point', 'spot'] as const) {
    for (const shadows of [true, false]) {
      const stats = { ...renderer.render(build(type, shadows), cam, { time: 0 }) };
      if (type === 'spot' && shadows) spotStats = stats;
      await readInto();
      // Behind the block, and as far from the light on the other side (toward the camera too, for good measure).
      results[`${type} ${shadows}`] = [lum([3, 0, 0]), lum([-3, 0, 0]), lum([0, 0, 3])];
      if (type === 'spot' && shadows) {
        const raw = Buffer.alloc((W * 4 + 1) * H);
        const bgra = (fakeContext as any).format === 'bgra8unorm';
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
            raw[d] = px[o + (bgra ? 2 : 0)];
            raw[d + 1] = px[o + 1];
            raw[d + 2] = px[o + (bgra ? 0 : 2)];
            raw[d + 3] = 255;
          }
        }
        writeFileSync(`${OUT}/light-shadows.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
      }
    }
  }
  const err = await device.popErrorScope();
  const show = JSON.stringify(results);
  check('point and spot light shadows render', !err && spotStats?.shadowCasters === 1, err?.message ?? JSON.stringify(spotStats));
  for (const type of ['point', 'spot']) {
    const [behind, other, front] = results[`${type} true`];
    const [behindOff] = results[`${type} false`];
    check(`a ${type} light's shadow falls behind the block`, behind < other * 0.4 && Math.abs(other - front) < other * 0.1, show);
    check(`a ${type} light without shadows lights it`, behindOff > other * 0.9, show);
  }
}

// ---- image-based lighting: a gradient sky is baked into the environment cubes when it changes, the brightest texel
// of the capture looks toward the sun (so the faces are laid out as WebGPU samples them), rougher mips are smoother,
// irradiance comes from where the sky is bright, and the BRDF table has its known corners. Saved as ibl.png: metal and
// plastic spheres from mirror to rough.
{
  const { Material, Light, createSphere, createPlane } = engine;
  const device = renderer.device;
  const env = (renderer as any).environment;
  const half = (h: number) => {
    const e = (h >> 10) & 31, m = h & 1023, sgn = h & 32768 ? -1 : 1;
    return sgn * (e === 0 ? (m / 1024) * 2 ** -14 : e === 31 ? Infinity : (1 + m / 1024) * 2 ** (e - 15));
  };
  /** Every texel of one mip of a 6-layer rgba16float texture, as [face][y][x] → rgb. */
  const readCube = async (texture: GPUTexture, mip: number, size: number) => {
    const bpr = Math.max(256, Math.ceil((size * 8) / 256) * 256);
    const out = device.createBuffer({ size: bpr * size * 6, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture, mipLevel: mip }, { buffer: out, bytesPerRow: bpr, rowsPerImage: size }, [size, size, 6]);
    device.queue.submit([e.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const u16 = new Uint16Array(out.getMappedRange().slice(0));
    out.destroy();
    const faces: number[][][][] = [];
    for (let f = 0; f < 6; f++) {
      const rows: number[][][] = [];
      for (let y = 0; y < size; y++) {
        const row: number[][] = [];
        for (let x = 0; x < size; x++) {
          const o = (f * bpr * size + y * bpr + x * 8) / 2;
          row.push([half(u16[o]), half(u16[o + 1]), half(u16[o + 2])]);
        }
        rows.push(row);
      }
      faces.push(rows);
    }
    return faces;
  };
  // cube.wgsl's mapping, for checking it against what WebGPU samples.
  const cubeDir = (face: number, u: number, v: number): [number, number, number] => {
    const d: [number, number, number][] = [[1, -v, -u], [-1, -v, u], [u, 1, v], [u, -1, -v], [u, -v, 1], [-u, -v, -1]];
    return vec3.normalize(d[face]);
  };
  const lum = (c: number[]) => c[0] + c[1] + c[2];

  const s = new Scene();
  Object.assign(s.sky, { mode: 'gradient', top: [0.1, 0.2, 0.6], horizon: [0.4, 0.45, 0.5], ground: [0.02, 0.02, 0.02], sunGlow: 2 });
  const sun = new GameObject('Sun');
  sun.light = new Light('directional', [1, 0.9, 0.8], 3);
  s.add(sun);
  const floor = new GameObject('Floor');
  floor.mesh = createPlane(30);
  floor.material = new Material('floor', { baseColor: [0.3, 0.3, 0.3, 1], roughness: 0.8 });
  s.add(floor);
  const sphere = createSphere(0.45, 48, 24);
  for (let i = 0; i < 6; i++) {
    for (const [row, metal] of [[0, 1], [1, 0]] as const) {
      const o = new GameObject(`Ball ${i}`);
      o.mesh = sphere;
      o.material = new Material('ball', { baseColor: metal ? [0.95, 0.8, 0.5, 1] : [0.7, 0.1, 0.1, 1], metallic: metal, roughness: i / 5 });
      o.transform.position = [(i - 2.5) * 1.1, 0.5, row * -1.2];
      s.add(o);
    }
  }
  const cam = new Camera();
  cam.position = [0, 2.2, 5.5];
  cam.target = [0, 0.4, -0.6];
  cam.aspect = W / H;

  const brightestToward = async (dir: [number, number, number]) => {
    sun.transform.rotation = quat.lookRotation(vec3.scale(dir, -1));
    s.updateMatrices();
    renderer.render(s, cam, { time: 0 });
    const faces = await readCube(env.env, 0, 128);
    let best = -1, at: [number, number, number] = [0, 0, 0];
    faces.forEach((rows, f) => rows.forEach((row, y) => row.forEach((c, x) => {
      if (lum(c) > best) {
        best = lum(c);
        at = cubeDir(f, ((x + 0.5) / 128) * 2 - 1, ((y + 0.5) / 128) * 2 - 1);
      }
    })));
    return (Math.acos(Math.min(1, vec3.dot(at, vec3.normalize(dir)))) * 180) / Math.PI;
  };
  device.pushErrorScope('validation');
  const bakes0 = env.bakes;
  const off = [await brightestToward([0.85, 0.3, 0.43]), await brightestToward([-0.3, 0.45, -0.84]), await brightestToward([0.2, 0.9, 0.1])];
  check('the capture is brightest toward the sun, on any face', off.every((a) => a < 3), off.map((a) => a.toFixed(1) + '°').join(' '));
  check('each sky change bakes it again', env.bakes === bakes0 + 3, `${env.bakes - bakes0}`);
  renderer.render(s, cam, { time: 0 });
  s.sky.lighting = 0.5;
  renderer.render(s, cam, { time: 0 });
  check('an unchanged sky, or only its lighting strength, is not baked again', env.bakes === bakes0 + 3, `${env.bakes - bakes0}`);
  s.sky.lighting = 1;

  const sharp = (await readCube(env.specular, 0, 128)).flat(2), rough = (await readCube(env.specular, 5, 4)).flat(2);
  const stats = (texels: number[][]) => {
    const l = texels.map(lum), mean = l.reduce((a, b) => a + b, 0) / l.length;
    return { mean, spread: Math.sqrt(l.reduce((a, b) => a + (b - mean) ** 2, 0) / l.length) / mean };
  };
  const a = stats(sharp), b = stats(rough);
  check('rougher mips are smoother, with about the same light', b.spread < a.spread * 0.7 && Math.abs(b.mean / a.mean - 1) < 0.35,
    `spread ${a.spread.toFixed(3)} → ${b.spread.toFixed(3)}, mean ${a.mean.toFixed(3)} → ${b.mean.toFixed(3)}`);
  const irr = await readCube(env.irradiance, 0, 32);
  const up = lum(irr[2][16][16]), down = lum(irr[3][16][16]);
  check('irradiance comes from the bright sky, not the dark ground', up > down * 3 && Number.isFinite(up), `up ${up.toFixed(3)} down ${down.toFixed(3)}`);

  const err = await device.popErrorScope();
  check('image-based lighting bakes without errors', !err, err?.message);

  // A second look at the table, through a small compute readback of its corners.
  {
    const module = device.createShaderModule({ code: `
      @group(0) @binding(0) var lut: texture_2d<f32>;
      @group(0) @binding(1) var<storage, read_write> out: array<vec4f, 3>;
      @compute @workgroup_size(1) fn main() {
        out[0] = textureLoad(lut, vec2u(63u, 0u), 0);
        out[1] = textureLoad(lut, vec2u(63u, 63u), 0);
        out[2] = textureLoad(lut, vec2u(0u, 63u), 0);
      }` });
    const pipe = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } });
    const buf = device.createBuffer({ size: 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const read = device.createBuffer({ size: 48, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    const p = e.beginComputePass();
    p.setPipeline(pipe);
    p.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: env.brdfView }, { binding: 1, resource: { buffer: buf } }] }));
    p.dispatchWorkgroups(1);
    p.end();
    e.copyBufferToBuffer(buf, 0, read, 0, 48);
    device.queue.submit([e.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const v = new Float32Array(read.getMappedRange().slice(0));
    read.destroy();
    const [smooth, roughHead, roughGrazing] = [[v[0], v[1]], [v[4], v[5]], [v[8], v[9]]];
    check('the BRDF table: a smooth surface seen head-on reflects F0 as is', smooth[0] > 0.9 && smooth[1] < 0.05, smooth.map((x) => x.toFixed(3)).join());
    // Reference values from integrating the same BRDF numerically (Monte Carlo, 200k samples) at those texel centers.
    const near = (got: number[], want: number[]) => got.every((x, i) => Math.abs(x - want[i]) < 0.02);
    check('…and a rough one as numerical integration says, head-on and at grazing angles', near(roughHead, [0.315, 0]) && near(roughGrazing, [0.594, 0.02]),
      `${roughHead.map((x) => x.toFixed(3))} / ${roughGrazing.map((x) => x.toFixed(3))}`);
  }

  // The picture: the sun low behind the camera's right shoulder.
  sun.transform.rotation = quat.lookRotation(vec3.normalize([-0.5, -0.45, -0.75]));
  s.updateMatrices();
  renderer.render(s, cam, { time: 0 });
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const e = device.createCommandEncoder();
  e.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
  device.queue.submit([e.finish()]);
  await out.mapAsync(GPUMapMode.READ);
  const px = new Uint8Array(out.getMappedRange().slice(0));
  out.destroy();
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
      raw[d] = px[o + (bgra ? 2 : 0)];
      raw[d + 1] = px[o + 1];
      raw[d + 2] = px[o + (bgra ? 0 : 2)];
      raw[d + 3] = 255;
    }
  }
  writeFileSync(`${OUT}/ibl.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// ---- post-processing: bloom spreads light brighter than its threshold; TAA antialiases over frames, stays stable on
// a still view and doesn't leave trails behind moving objects. Saved as bloom.png, taa.png and taa-motion.png.
{
  const { Material, createSphere, createCube } = engine;
  const device = renderer.device;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const readFrame = async () => {
    const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(out.getMappedRange()).slice();
    out.destroy();
    return px;
  };
  const savePNG = (px: Uint8Array, name: string) => {
    const raw = Buffer.alloc((W * 4 + 1) * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
        raw[d] = px[o + (bgra ? 2 : 0)];
        raw[d + 1] = px[o + 1];
        raw[d + 2] = px[o + (bgra ? 0 : 2)];
        raw[d + 3] = 255;
      }
    }
    writeFileSync(`${OUT}/${name}`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
  };
  const cam = new Camera();
  cam.position = [0, 0, 10];
  cam.target = [0, 0, 0];
  const green = (px: Uint8Array, p: [number, number, number]) => {
    const [x, y] = cam.worldToScreen(p, W, H)!;
    return px[Math.round(y) * bpr + Math.round(x) * 4 + 1];
  };
  const brightness = (px: Uint8Array, x: number, y: number) => px[y * bpr + x * 4 + 1];

  // Bloom: a small, very bright sphere on black.
  const s = new Scene();
  s.background = [0, 0, 0];
  const orb = new GameObject('Orb');
  orb.mesh = createSphere(0.5);
  orb.material = new Material('orb', { baseColor: [0, 0, 0, 1], unlit: true, emissive: [1, 0.8, 0.4], emissiveStrength: 20 });
  s.add(orb);
  const dim = new GameObject('Dim');
  dim.mesh = createSphere(0.5);
  dim.material = new Material('dim', { baseColor: [0.4, 0.4, 0.4, 1], unlit: true });
  dim.transform.position = [-4, 0, 0];
  s.add(dim);
  s.updateMatrices();
  device.pushErrorScope('validation');
  renderer.render(s, cam, { time: 0 });
  const plain = await readFrame();
  s.post.bloom = 1;
  const bloomStats = { ...renderer.render(s, cam, { time: 0 }) };
  const bloomed = await readFrame();
  s.post.bloomThreshold = 50;
  renderer.render(s, cam, { time: 0 });
  const high = await readFrame();
  s.post.bloomThreshold = 1;
  s.post.antialiasing = 'taa';
  renderer.render(s, cam, { time: 0 });
  const bloomErr = await device.popErrorScope();
  check('bloom renders, with MSAA and with TAA', !bloomErr && bloomStats.drawCalls === 2, bloomErr?.message ?? JSON.stringify(bloomStats));
  const near: [number, number, number] = [1.1, 0, 0], beside: [number, number, number] = [-4, 1, 0];
  check('without bloom, the space around a bright light is dark', green(plain, near) < 3, String(green(plain, near)));
  check('with bloom, it glows over its surroundings', green(bloomed, near) > 25 && green(bloomed, [2.5, 0, 0]) > green(plain, [2.5, 0, 0]),
    `${green(bloomed, near)} near, ${green(bloomed, [2.5, 0, 0])} farther`);
  // Beside the dim sphere there's only the bright one's glow: as much as on the other side, as far from it.
  const mirror: [number, number, number] = [4, 1, 0];
  check('surfaces below the threshold don\'t glow', Math.abs(green(bloomed, beside) - green(bloomed, mirror)) < 3 && Math.abs(green(plain, [-4, 0, 0]) - green(bloomed, [-4, 0, 0])) < 8,
    `${green(bloomed, beside)} beside it, ${green(bloomed, mirror)} opposite`);
  check('a threshold above everything leaves the frame as it was', green(high, near) < 3, String(green(high, near)));
  savePNG(bloomed, 'bloom.png');

  // TAA on a still view: a white box turned on its corner, unlit on black, so every edge is slanted.
  const t = new Scene();
  t.background = [0, 0, 0];
  const box = new GameObject('Box');
  box.mesh = createCube(3);
  box.material = new Material('white', { baseColor: [1, 1, 1, 1], unlit: true });
  box.transform.setEulerDeg(0, 0, 33);
  t.add(box);
  t.updateMatrices();
  // Pixels between black and white along the edges: antialiasing.
  const partial = (px: Uint8Array) => {
    let n = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (brightness(px, x, y) > 40 && brightness(px, x, y) < 190) n++;
    return n;
  };
  device.pushErrorScope('validation');
  renderer.render(t, cam, { time: 0 });
  const msaa = await readFrame();
  t.post.antialiasing = 'taa';
  renderer.render(t, cam, { time: 0 });
  const firstFrame = await readFrame();
  for (let i = 0; i < 24; i++) renderer.render(t, cam, { time: 0 });
  const settled = await readFrame();
  renderer.render(t, cam, { time: 0 });
  const next = await readFrame();
  let diff = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) diff += Math.abs(brightness(settled, x, y) - brightness(next, x, y));
  check('the first TAA frame is aliased (nothing to blend with yet)', partial(firstFrame) < partial(msaa) * 0.4, `${partial(firstFrame)} vs ${partial(msaa)} with MSAA`);
  // How smooth the settled frame is depends on where the jitter sequence stands, which the tests before this one
  // decide (frames rendered so far): between about 0.58 and 0.69 of MSAA's partial pixels.
  check('after a few frames its edges are antialiased', partial(settled) > partial(msaa) * 0.5, `${partial(settled)} vs ${partial(msaa)} with MSAA`);
  check('and a still view stays still', diff / (W * H) < 0.5, `${(diff / (W * H)).toFixed(3)} mean change per pixel`);
  check('the inside of a flat surface keeps its color', brightness(settled, W >> 1, H >> 1) === brightness(msaa, W >> 1, H >> 1),
    `${brightness(settled, W >> 1, H >> 1)} vs ${brightness(msaa, W >> 1, H >> 1)}`);
  savePNG(settled, 'taa.png');

  // TAA with motion: the box slides right; no trail where it was.
  box.transform.position = [-3, 0, 0];
  box.transform.scale = [0.5, 0.5, 0.5];
  for (let i = 0; i <= 20; i++) {
    box.transform.position = [-3 + i * 0.3, 0, 0];
    t.updateMatrices();
    renderer.render(t, cam, { time: i / 60 });
  }
  const moved = await readFrame();
  const taaErr = await device.popErrorScope();
  check('TAA renders without errors', !taaErr, taaErr?.message ?? '');
  check('a moving object leaves no trail and stays solid', green(moved, [-3, 0, 0]) < 5 && green(moved, [1.5, 0, 0]) < 5 && green(moved, [3, 0, 0]) > 200,
    `start ${green(moved, [-3, 0, 0])}, behind ${green(moved, [1.5, 0, 0])}, at ${green(moved, [3, 0, 0])}`);
  savePNG(moved, 'taa-motion.png');
}

// ---- profiler: CPU sections from the renderer, and GPU time per frame graph pass where the device can time them
{
  const { profiler } = engine;
  const device = renderer.device;
  profiler.enabled = true;
  device.pushErrorScope('validation');
  for (let i = 0; i < 3; i++) {
    profiler.begin('render');
    renderer.render(scene, camera, { grid: true, overlay, time: 0.5 });
    profiler.end();
    profiler.endFrame(16);
  }
  const profErr = await device.popErrorScope();
  await device.queue.onSubmittedWorkDone();
  for (let i = 0; i < 20 && profiler.gpuSupported && profiler.gpu.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  profiler.enabled = false;
  const names = profiler.sections.map((s: any) => `${s.depth}:${s.name}`);
  check('profiler: the renderer reports its CPU sections', !profErr && names.join() === '0:render,1:prepare,2:cull + batch,2:foliage,1:2D,1:particles,1:passes' && profiler.cpuMs > 0,
    profErr?.message ?? `${names.join()} ${profiler.cpuMs.toFixed(2)} ms`);
  const gpuNames = profiler.gpu.map((g: any) => g.name).join();
  if (profiler.gpuSupported) {
    check('profiler: GPU time per pass', gpuNames === 'shadow 0,shadow 1,shadow 2,shadow 3,light shadow 0,light clustering,main,bloom prefilter,' +
      'bloom down 1,bloom down 2,bloom down 3,bloom down 4,bloom down 5,bloom up 4,bloom up 3,bloom up 2,bloom up 1,bloom up 0,tonemap,overlay' && profiler.gpu.every((g: any) => g.ms >= 0) && profiler.gpuMs > 0,
      profiler.gpu.map((g: any) => `${g.name} ${g.ms.toFixed(3)} ms`).join(', '));
  } else {
    console.log('SKIP profiler: GPU time per pass (no timestamp-query on this device)');
  }
}

// ---- particles: every pipeline builds; a system simulated on the GPU draws where it emits and moves its particles on,
// with MSAA and with TAA, added or blended by alpha; clear() empties it; a local-space system moves with its object.
// Saved as particles.png (a fountain, to look at).
{
  const { ParticleSystem, updateParticles, Material, createPlane } = engine;
  const device = renderer.device;
  const particles = (renderer as any).particles;
  device.pushErrorScope('validation');
  particles.allPipelines();
  const pipeErr = await device.popErrorScope();
  check('every particle pipeline builds', !pipeErr, pipeErr?.message ?? '');

  const s = new Scene();
  s.background = [0, 0, 0];
  s.post.bloom = 0;
  const cam = new Camera();
  cam.position = [0, 0, 6];
  cam.target = [0, 0, 0];
  cam.aspect = W / H;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const readFrame = async () => {
    const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(out.getMappedRange()).slice();
    out.destroy();
    return px;
  };
  const rgbAt = (px: Uint8Array, p: [number, number, number]) => {
    const q = cam.worldToScreen(p, W, H)!;
    const o = Math.round(q[1]) * bpr + Math.round(q[0]) * 4;
    return bgra ? [px[o + 2], px[o + 1], px[o]] : [px[o], px[o + 1], px[o + 2]];
  };
  const red = (c: number[]) => c[0] > 120 && c[1] < 0.6 * c[0] && c[2] < 0.6 * c[0];
  // One frame as the engine runs it: the emitters advance, then the renderer simulates and draws.
  const frame = async (dt = 1 / 60) => {
    updateParticles(s, dt);
    device.pushErrorScope('validation');
    const stats = renderer.render(s, cam, { time: 0 });
    const err = await device.popErrorScope();
    return { stats, err };
  };

  const emitter = new GameObject('Emitter');
  const ps = new ParticleSystem({
    shape: 'cone', angle: 0, radius: 0, speed: [1, 1], size: [0.5, 0.5], lifetime: [10, 10], rate: 0, burst: 0,
    color: [1, 0.1, 0.05, 1], color2: [1, 0.1, 0.05, 1], endColor: [1, 0.1, 0.05, 1], intensity: 1, gravity: 0,
  });
  emitter.attachComponent(ps);
  s.add(emitter);
  s.updateMatrices();
  const first = await frame();
  check('a system with nothing emitted yet draws nothing, and is drawn', !first.err && first.stats.particleSystems === 1 && !red(rgbAt(await readFrame(), [0, 0, 0])),
    first.err?.message ?? JSON.stringify(first.stats));
  ps.emit(1);
  const emitted = await frame(0);
  check('an emitted particle is drawn where it was spawned', !emitted.err && red(rgbAt(await readFrame(), [0, 0, 0])), emitted.err?.message ?? '');
  for (let i = 0; i < 60; i++) await frame();
  const moved = await readFrame();
  check('a second later it has moved a meter up (+Y, 1 m/s), simulated step by step on the GPU', red(rgbAt(moved, [0, 1, 0])) && !red(rgbAt(moved, [0, 0, 0])),
    `${rgbAt(moved, [0, 1, 0])} at 1 m, ${rgbAt(moved, [0, 0, 0])} at 0`);
  s.post.antialiasing = 'taa';
  const taa = await frame(0);
  check('with TAA too', !taa.err && red(rgbAt(await readFrame(), [0, 1, 0])), taa.err?.message ?? '');
  s.post.antialiasing = 'msaa';
  ps.clear();
  await frame(0);
  check('clear() empties it', !red(rgbAt(await readFrame(), [0, 1, 0])));

  // Local space: particles move with the object.
  ps.space = 'local';
  ps.speed = [0, 0];
  ps.emit(1);
  await frame(0);
  emitter.transform.position = [-1.5, 0, 0];
  s.updateMatrices();
  await frame(0);
  const local = await readFrame();
  check('local space: a particle moves with its object', red(rgbAt(local, [-1.5, 0, 0])) && !red(rgbAt(local, [0, 0, 0])));
  ps.space = 'world';
  ps.clear();
  ps.emit(1);
  await frame(0);
  emitter.transform.position = [1.5, 0, 0];
  s.updateMatrices();
  await frame(0);
  const world = await readFrame();
  check('world space: it stays where it was emitted', red(rgbAt(world, [-1.5, 0, 0])) && !red(rgbAt(world, [1.5, 0, 0])));

  // Alpha blending covers what's behind by the particle's alpha.
  const wall = new GameObject('Wall');
  wall.mesh = createPlane(20);
  wall.material = new Material('wall', { baseColor: [0, 0, 1, 1], unlit: true });
  wall.transform.rotation = quat.fromEulerDeg(90, 0, 0);
  wall.transform.position = [0, 0, -1];
  s.add(wall);
  ps.clear();
  ps.blend = 'alpha';
  ps.color = ps.color2 = ps.endColor = [1, 0, 0, 0.5];
  emitter.transform.position = [0, 0, 0];
  s.updateMatrices();
  ps.emit(1);
  const blended = await frame(0);
  const mix = rgbAt(await readFrame(), [0, 0, 0]);
  const wallOnly = rgbAt(await readFrame(), [1.2, 1.2, -1]);
  // Half of each in linear light, which tone mapping and gamma show as about 0.85 of the full colors.
  check('alpha: half red over the blue wall', !blended.err && mix[0] > 100 && mix[1] < 40 && mix[2] > 100 && mix[2] < wallOnly[2] - 10, blended.err?.message ?? `${mix} over ${wallOnly}`);

  // A fountain of sparks over the wall, for the eye.
  s.remove(emitter);
  const fountain = new GameObject('Fountain');
  fountain.attachComponent(new ParticleSystem({ maxParticles: 2000, stretch: 0.04 }));
  fountain.transform.position = [0, -1.6, 0];
  s.add(fountain);
  s.post.bloom = 0.35;
  s.updateMatrices();
  for (let i = 0; i < 120; i++) await frame();
  const look = await readFrame();
  let bright = 0;
  for (let i = 0; i < look.length; i += 4) if (look[i] + look[i + 1] + look[i + 2] > 400) bright++;
  check('the default system sprays a fountain of sparks', bright > 200, `${bright} bright pixels`);
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
      raw[d] = look[o + (bgra ? 2 : 0)];
      raw[d + 1] = look[o + 1];
      raw[d + 2] = look[o + (bgra ? 0 : 2)];
      raw[d + 3] = 255;
    }
  }
  writeFileSync(`${OUT}/particles.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// ---- game UI: every widget builds its geometry and draws in the HUD (glyphs are the stand-in boxes). Saved as ui.png.
{
  const { Button, Toggle, Slider, VirtualStick, Layout2D, ProgressBar, TextField, Dropdown } = engine;
  const device = renderer.device;
  const s = new Scene();
  s.background = [0.1, 0.12, 0.15];
  s.post.bloom = 0;
  const menu = s.add(new GameObject('Menu'));
  menu.attachComponent(new Layout2D({ spacing: 10 }));
  menu.add(new GameObject('Play')).attachComponent(new Button({ text: 'Play' }));
  menu.add(new GameObject('Sound')).attachComponent(new Toggle({ text: 'Sound', checked: true }));
  menu.add(new GameObject('Volume')).attachComponent(new Slider({ value: 0.7 }));
  menu.add(new GameObject('Loading')).attachComponent(new Slider({ value: 0.3, interactable: false, height: 10 }));
  menu.add(new GameObject('Health')).attachComponent(new ProgressBar({ value: 0.6, fillColor: [0.9, 0.2, 0.3, 1] }));
  menu.add(new GameObject('Name')).attachComponent(new TextField({ text: 'Player One' }));
  // Open: its list draws over everything (here, over the stick's corner of the menu).
  menu.add(new GameObject('Mode')).attachComponent(new Dropdown({ options: ['Easy', 'Normal', 'Hard'] })).open();
  s.add(new GameObject('Stick')).attachComponent(new VirtualStick()).transform.position = [100, 100, 0];
  engine.layoutUI(s);
  const cam = new Camera();
  device.pushErrorScope('validation');
  const st = renderer.render(s, cam, { time: 0 });
  const uiErr = await device.popErrorScope();
  check('every widget draws', !uiErr && st.elements2D === 8, uiErr?.message ?? JSON.stringify(st));
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const e = device.createCommandEncoder();
  e.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
  device.queue.submit([e.finish()]);
  await out.mapAsync(GPUMapMode.READ);
  const px = new Uint8Array(out.getMappedRange()).slice();
  out.destroy();
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
      raw[d] = px[o + (bgra ? 2 : 0)];
      raw[d + 1] = px[o + 1];
      raw[d + 2] = px[o + (bgra ? 0 : 2)];
      raw[d + 3] = 255;
    }
  }
  writeFileSync(`${OUT}/ui.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// ---- clustered lighting: 1,001 point lights at once (past the old cap of 128). The GPU's cluster lists match the CPU
// reference (clusters.ts), every light draws, and pixels are lit only where a light reaches. Saved as clusters.png.
{
  const { Material, Light, createPlane, selectLights, frustumPlanes, clusterGrid, assignLights, viewSphere, clusterList, CLUSTER_COUNT, CLUSTER_LIST_ENTRIES, MAX_LIGHTS } = engine;
  const device = renderer.device;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const cam = new Camera();
  cam.position = [0, 14, 9];
  cam.target = [0, 0, -2];
  cam.aspect = W / H;
  const s = new Scene();
  s.background = [0, 0, 0];
  s.ambientIntensity = 0;
  const ground = new GameObject('Ground');
  ground.mesh = createPlane(40);
  ground.material = new Material('ground', { baseColor: [0.8, 0.8, 0.8, 1], roughness: 1 });
  ground.castShadows = false;
  s.add(ground);
  // A field of small white lights from z = -10 to 0, and one red light alone at (0, 0.3, 4), added last.
  for (let i = 0; i < 40; i++) {
    for (let j = 0; j < 25; j++) {
      const o = new GameObject(`L${i}.${j}`);
      o.light = new Light('point', [1, 1, 1], 1.5);
      o.light.range = 0.8;
      o.transform.position = [-9.75 + i * 0.5, 0.3, -10 + j * 0.4];
      s.add(o);
    }
  }
  const red = new GameObject('Red');
  red.light = new Light('point', [1, 0, 0], 4);
  red.light.range = 1.5;
  red.transform.position = [0, 0.3, 4];
  s.add(red);
  s.updateMatrices();

  device.pushErrorScope('validation');
  const stats = { ...renderer.render(s, cam, { time: 0 }) };
  const lists = device.createBuffer({ size: CLUSTER_LIST_ENTRIES * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const pixels = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const e = device.createCommandEncoder();
  e.copyBufferToBuffer(renderer.clusters.lists, 0, lists, 0, CLUSTER_LIST_ENTRIES * 4);
  e.copyTextureToBuffer({ texture: current! }, { buffer: pixels, bytesPerRow: bpr }, [W, H]);
  device.queue.submit([e.finish()]);
  await Promise.all([lists.mapAsync(GPUMapMode.READ), pixels.mapAsync(GPUMapMode.READ)]);
  const gpu = new Uint32Array(lists.getMappedRange()).slice();
  const px = new Uint8Array(pixels.getMappedRange()).slice();
  lists.destroy();
  pixels.destroy();
  const err = await device.popErrorScope();
  check('1,001 lights render without errors, none dropped', !err && stats.lights === 1001 && stats.lightsDropped === 0 && 1001 <= MAX_LIGHTS, err?.message ?? JSON.stringify(stats));

  // The CPU reference, from the same lights in the same order.
  const frameLights: any[] = [];
  selectLights(s.query(Light), cam.position, frustumPlanes(cam.viewProjection()), MAX_LIGHTS, frameLights);
  const spheres = new Float32Array(frameLights.length * 4);
  const view = cam.view();
  frameLights.forEach((l, i) => viewSphere(view, l.transform.worldPosition, l.range, spheres, i));
  const cpu = assignLights(clusterGrid(cam.projection(), false, cam.near, cam.far, W, H), spheres, 0);
  let differ = 0, listed = 0;
  for (let c = 0; c < CLUSTER_COUNT; c++) {
    // The GPU hands out room in the shared list in no fixed order: compare each cluster's own list.
    const want = clusterList(cpu, c), got = clusterList(gpu, c);
    listed += want.length;
    if (want.length !== got.length || want.some((v: number, k: number) => got[k] !== v)) differ++;
  }
  // Float32 on the GPU against float64 here: a light exactly on a cluster's edge may land on either side.
  check('the GPU\'s cluster lists match the CPU reference', differ <= CLUSTER_COUNT * 0.002 && listed > 1000, `${differ} of ${CLUSTER_COUNT} clusters differ, ${listed} entries`);

  const lum = (p: [number, number, number]) => {
    const [x, y] = cam.worldToScreen(p, W, H)!;
    const o = Math.round(y) * bpr + Math.round(x) * 4;
    const bgra = (fakeContext as any).format === 'bgra8unorm';
    return [px[o + (bgra ? 2 : 0)], px[o + 1], px[o + (bgra ? 0 : 2)]];
  };
  const under = lum([0.25, 0, -6]), last = lum([0, 0, 4]), dark = lum([5, 0, 3]), between = lum([0, 0, 2]);
  const show = JSON.stringify({ under, last, dark, between });
  check('the ground under the field is lit', under[0] > 60 && Math.abs(under[0] - under[2]) < 20, show);
  check('the last light added (number 1,001) lights its spot red', last[0] > 60 && last[1] < last[0] / 3, show);
  check('ground no light reaches stays black', Math.max(...dark) < 4 && Math.max(...between) < 4, show);
  // Over the whole field, every light lights the ground under it: a cluster that lost lights would leave a dark tile.
  let darkSpots = 0;
  for (let i = 0; i < 40; i++) {
    for (let j = 0; j < 25; j++) {
      const p: [number, number, number] = [-9.75 + i * 0.5, 0, -10 + j * 0.4];
      const [x, y] = cam.worldToScreen(p, W, H)!;
      if (x >= 0 && x < W && y >= 0 && y < H && lum(p)[0] < 100) darkSpots++;
    }
  }
  check('the ground under every light of the field is lit (no cluster dropped lights)', darkSpots === 0, `${darkSpots} dark`);
  const raw = Buffer.alloc((W * 4 + 1) * H);
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
      raw[d] = px[o + (bgra ? 2 : 0)];
      raw[d + 1] = px[o + 1];
      raw[d + 2] = px[o + (bgra ? 0 : 2)];
      raw[d + 3] = 255;
    }
  }
  writeFileSync(`${OUT}/clusters.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// ---- foliage: a field of tufts on a ground plane, culled on the GPU. The objects it writes for the camera are the
// instances the CPU reference (cullFoliage) keeps, the field shows in the frame, and casting shadows draws it into the
// cascades. Saved as foliage.png.
{
  const { Material, Light, Foliage, cullFoliage, frustumPlanes, createPlane, createCube } = engine;
  const device = renderer.device;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const cam = new Camera();
  cam.position = [0, 6, 14];
  cam.target = [0, 0, 0];
  cam.aspect = W / H;
  const s = new Scene();
  s.background = [0, 0, 0];
  s.ambientIntensity = 0.3;
  const sun = new GameObject('Sun');
  sun.light = new Light('directional', [1, 1, 1], 2);
  sun.light.castShadows = true;
  sun.transform.rotation = quat.lookRotation(vec3.normalize([0.3, -1, -0.4]));
  s.add(sun);
  const ground = s.add(new GameObject('Ground'));
  ground.mesh = createPlane(30, 15);
  ground.material = new Material('soil', { baseColor: [0.25, 0.2, 0.15, 1], roughness: 1 });
  const tuft = ground.add(new GameObject('Tuft'));
  tuft.mesh = createCube(0.25);
  tuft.material = new Material('tuft', { baseColor: [0.1, 0.8, 0.1, 1], roughness: 1 });
  tuft.setActive(false);
  const foliage = ground.attachComponent(new Foliage({ source: 'Tuft', density: 3, fadeStart: 12, fadeEnd: 20 }));
  s.updateMatrices();

  device.pushErrorScope('validation');
  const stats = { ...renderer.render(s, cam, { time: 0 }) };
  const draw = (renderer as any).foliageDraws[0].draw;
  const args = device.createBuffer({ size: 20, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const objects = device.createBuffer({ size: draw.region(0).slots * 208, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const pixels = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const e = device.createCommandEncoder();
  e.copyBufferToBuffer(draw.args, 0, args, 0, 20);
  e.copyBufferToBuffer(draw.objects, 0, objects, 0, draw.region(0).slots * 208);
  e.copyTextureToBuffer({ texture: current! }, { buffer: pixels, bytesPerRow: bpr }, [W, H]);
  device.queue.submit([e.finish()]);
  await Promise.all([args.mapAsync(GPUMapMode.READ), objects.mapAsync(GPUMapMode.READ), pixels.mapAsync(GPUMapMode.READ)]);
  const a = new Uint32Array(args.getMappedRange()).slice();
  const obj = new Float32Array(objects.getMappedRange()).slice();
  const px = new Uint8Array(pixels.getMappedRange()).slice();
  args.destroy();
  objects.destroy();
  pixels.destroy();
  const err = await device.popErrorScope();
  const scatter = foliage.instances();
  check('foliage renders without errors', !err && stats.foliage === scatter.count && scatter.count > 2000, err?.message ?? JSON.stringify(stats));

  const m = tuft.mesh;
  const center: [number, number, number] = [(m.boundsMin[0] + m.boundsMax[0]) / 2, (m.boundsMin[1] + m.boundsMax[1]) / 2, (m.boundsMin[2] + m.boundsMax[2]) / 2];
  const radius = Math.hypot(m.boundsMax[0] - center[0], m.boundsMax[1] - center[1], m.boundsMax[2] - center[2]);
  const cpu = cullFoliage(scatter.data, scatter.count, frustumPlanes(cam.viewProjection()), cam.position, 12, 20, center, radius);
  // The GPU writes the survivors in no fixed order: compare them as sets of positions.
  const key = (x: number, y: number, z: number) => `${x.toFixed(3)} ${y.toFixed(3)} ${z.toFixed(3)}`;
  const want = new Set(cpu.map((i) => key(scatter.data[i * 8], scatter.data[i * 8 + 1], scatter.data[i * 8 + 2])));
  const got = new Set<string>();
  for (let k = 0; k < a[1]; k++) got.add(key(obj[k * 52 + 12], obj[k * 52 + 13], obj[k * 52 + 14]));
  let missing = 0;
  for (const w of want) if (!got.has(w)) missing++;
  // Float32 on the GPU against float64 here: an instance right at a plane or the fade's edge may land on either side.
  check('the GPU draws the instances the CPU reference keeps', a[0] === m.indices.length && Math.abs(a[1] - cpu.length) <= Math.max(2, cpu.length * 0.002) && missing <= Math.max(2, cpu.length * 0.002) && cpu.length > 300,
    `${a[1]} drawn, ${cpu.length} by the CPU, ${missing} missing, of ${scatter.count}`);
  check('…fewer than scattered: the fade and the frustum leave some out', a[1] < scatter.count * 0.9, `${a[1]} of ${scatter.count}`);
  // The count the renderer reads back arrives a frame or more later.
  for (let i = 0; i < 20 && renderer.stats.foliageDrawn !== a[1]; i++) {
    await device.queue.onSubmittedWorkDone();
    await new Promise((r) => setTimeout(r, 10));
    renderer.render(s, cam, { time: 0 });
  }
  check('the renderer reads back how many it drew', renderer.stats.foliageDrawn === a[1] && renderer.stats.foliageShadows === 0, `${renderer.stats.foliageDrawn} / ${a[1]}`);

  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const lum = (p: [number, number, number]) => {
    const [x, y] = cam.worldToScreen(p, W, H)!;
    const o = Math.round(y) * bpr + Math.round(x) * 4;
    return [px[o + (bgra ? 2 : 0)], px[o + 1], px[o + (bgra ? 0 : 2)]];
  };
  let green = 0;
  for (let y = 0; y < H; y += 4) for (let x = 0; x < W; x += 4) {
    const o = y * bpr + x * 4;
    if (px[o + 1] > px[o + (bgra ? 2 : 0)] * 1.5 && px[o + 1] > 40) green++;
  }
  check('the field shows in the frame', green > 500, `${green} green samples; near the camera ${JSON.stringify(lum([0, 0, 6]))}`);

  // Wind: the field sways with time (the same frame twice otherwise).
  const frameAt = async (time: number) => {
    renderer.render(s, cam, { time });
    const out = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: current! }, { buffer: out, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([enc.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(out.getMappedRange()).slice();
    out.destroy();
    return bytes;
  };
  const changed = (x: Uint8Array, y: Uint8Array) => x.reduce((n, v, i) => n + (Math.abs(v - y[i]) > 8 ? 1 : 0), 0);
  const still = changed(await frameAt(0), await frameAt(0.7));
  foliage.windStrength = 0.3;
  device.pushErrorScope('validation');
  const windy = changed(await frameAt(0), await frameAt(0.7));
  const windErr = await device.popErrorScope();
  foliage.windStrength = 0;
  check('wind sways foliage over time; still foliage stays put', !windErr && still === 0 && windy > 1000, windErr?.message ?? `${still} / ${windy} bytes changed`);

  // LOD: past lodDistance the copies draw a second, red mesh, from the end of the camera's region.
  const low = ground.add(new GameObject('Tuft Low'));
  low.mesh = createCube(0.25);
  low.material = new Material('tuft low', { baseColor: [0.9, 0.05, 0.05, 1], roughness: 1 });
  low.setActive(false);
  foliage.lodSource = 'Tuft Low';
  foliage.lodDistance = 13;
  device.pushErrorScope('validation');
  renderer.render(s, cam, { time: 0 });
  const lodArgs = device.createBuffer({ size: 40, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const le = device.createCommandEncoder();
  le.copyBufferToBuffer((renderer as any).foliageDraws[0].draw.args, 0, lodArgs, 0, 40);
  device.queue.submit([le.finish()]);
  await lodArgs.mapAsync(GPUMapMode.READ);
  const la = new Uint32Array(lodArgs.getMappedRange()).slice();
  lodArgs.destroy();
  const lodErr = await device.popErrorScope();
  const farCpu: number[] = [];
  const nearCpu = cullFoliage(scatter.data, scatter.count, frustumPlanes(cam.viewProjection()), cam.position, 12, 20, center, radius, farCpu, 13);
  const close = (x: number, y: number) => Math.abs(x - y) <= Math.max(2, y * 0.002);
  check('a LOD level draws the copies past lodDistance with its own mesh', !lodErr && la[5] === low.mesh.indices.length && close(la[1], nearCpu.length) && close(la[6], farCpu.length) && farCpu.length > 50,
    lodErr?.message ?? `near ${la[1]} / ${nearCpu.length}, far ${la[6]} / ${farCpu.length}`);
  foliage.lodSource = '';

  // Casting shadows: the same instances go into the cascades too.
  foliage.castShadows = true;
  device.pushErrorScope('validation');
  renderer.render(s, cam, { time: 0 });
  const shadowErr = await device.popErrorScope();
  check('foliage that casts shadows is culled for the cascades too', !shadowErr && (renderer as any).foliageDraws[0].draw.views > 1, shadowErr?.message ?? '');
  // …and for a point light's six cube faces, when one casts shadows over the field.
  const lamp = s.add(new GameObject('Lamp'));
  lamp.light = new Light('point', [1, 0.8, 0.5], 20);
  lamp.light.range = 6;
  lamp.light.castShadows = true;
  lamp.transform.position = [0, 1.5, 2];
  s.updateMatrices();
  device.pushErrorScope('validation');
  renderer.render(s, cam, { time: 0 });
  const lampErr = await device.popErrorScope();
  const lit = (renderer as any).foliageDraws[0].draw;
  for (let i = 0; i < 20 && !(renderer.stats.foliageShadows > 0 && lit.views === lit.firstLocal + 6); i++) {
    await device.queue.onSubmittedWorkDone();
    await new Promise((r) => setTimeout(r, 10));
    renderer.render(s, cam, { time: 0 });
  }
  check('…and for a point light\'s cube faces', !lampErr && lit.views === lit.firstLocal + 6 && lit.region(lit.firstLocal).slots <= lit.region(0).slots && renderer.stats.foliageShadows > 0,
    lampErr?.message ?? `${lit.views} views, first local ${lit.firstLocal}, ${renderer.stats.foliageShadows} in shadows`);
  s.remove(lamp);
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
      raw[d] = px[o + (bgra ? 2 : 0)];
      raw[d + 1] = px[o + 1];
      raw[d + 2] = px[o + (bgra ? 0 : 2)];
      raw[d + 3] = 255;
    }
  }
  writeFileSync(`${OUT}/foliage.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// ---- terrain: rolling heights in chunks, drawn and shadowed like meshes, at full detail near and coarser far.
// Saved as terrain.png.
{
  const { Material, Light, Terrain, TerrainData } = engine;
  const device = renderer.device;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const s = new Scene();
  s.background = [0, 0, 0];
  s.ambientIntensity = 0.2;
  const sun = s.add(new GameObject('Sun'));
  sun.light = new Light('directional', [1, 0.95, 0.85], 3);
  sun.light.castShadows = true;
  sun.transform.rotation = quat.lookRotation(vec3.normalize([0.5, -0.7, -0.3]));
  const data = new TerrainData('Hills', 128);
  for (let j = 0; j <= 128; j++) for (let i = 0; i <= 128; i++) data.heights[j * 129 + i] = Math.sin(i / 9) * Math.cos(j / 13) * 6 + i * 0.05;
  const ground = s.add(new GameObject('Ground'));
  ground.attachComponent(new Terrain({ data, size: 200 }));
  ground.material = new Material('Grass', { baseColor: [0.3, 0.5, 0.2, 1], roughness: 0.9 });
  s.updateMatrices();
  const cam = new Camera();
  cam.position = [0, 30, 90];
  cam.target = [0, 0, 0];
  cam.aspect = W / H;
  cam.far = 1000;
  device.pushErrorScope('validation');
  const nearStats = { ...renderer.render(s, cam, { time: 0 }) };
  const pixels = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const e = device.createCommandEncoder();
  e.copyTextureToBuffer({ texture: current! }, { buffer: pixels, bytesPerRow: bpr }, [W, H]);
  device.queue.submit([e.finish()]);
  await pixels.mapAsync(GPUMapMode.READ);
  const px = new Uint8Array(pixels.getMappedRange()).slice();
  pixels.destroy();
  const farCam = new Camera();
  farCam.position = [0, 300, 900];
  farCam.target = [0, 0, 0];
  farCam.aspect = W / H;
  farCam.far = 3000;
  const farStats = { ...renderer.render(s, farCam, { time: 0 }) };
  const err = await device.popErrorScope();
  const chunks = (128 / 32) ** 2;
  check('a terrain renders without errors, its chunks drawn and casting shadows', !err && nearStats.instances >= 8 && nearStats.instances <= chunks && nearStats.shadowCasters > 0,
    err?.message ?? JSON.stringify(nearStats));
  check('…far away with fewer triangles', farStats.triangles < nearStats.triangles * 0.6, `${farStats.triangles} < ${nearStats.triangles}`);
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  let lit = 0;
  for (let y = Math.floor(H * 0.6); y < H; y += 4) for (let x = 0; x < W; x += 4) {
    const o = y * bpr + x * 4;
    if (px[o + 1] > 20) lit++;
  }
  check('the ground fills the bottom of the frame', lit > (W / 4) * (H * 0.4 / 4) * 0.9, `${lit}`);

  // Splat layers: a green one, and a red one painted around (-30, 30); the paint shows where it was put.
  const { TerrainLayer } = engine;
  const terrain = ground.getComponent(Terrain)!;
  terrain.layers = [new TerrainLayer({ color: [0.1, 0.5, 0.05] }), new TerrainLayer({ color: [0.7, 0.05, 0.03] })];
  for (let k = 0; k < 3; k++) terrain.paintSplat(-30, 30, 16, 1, 1);
  device.pushErrorScope('validation');
  renderer.render(s, cam, { time: 0 });
  const splatPx = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const se = device.createCommandEncoder();
  se.copyTextureToBuffer({ texture: current! }, { buffer: splatPx, bytesPerRow: bpr }, [W, H]);
  device.queue.submit([se.finish()]);
  await splatPx.mapAsync(GPUMapMode.READ);
  const sp = new Uint8Array(splatPx.getMappedRange()).slice();
  splatPx.destroy();
  const splatErr = await device.popErrorScope();
  const rgbAt = (p: [number, number, number]) => {
    const [x, y] = cam.worldToScreen(p, W, H)!;
    const o = Math.round(y) * bpr + Math.round(x) * 4;
    return [sp[o + (bgra ? 2 : 0)], sp[o + 1], sp[o + (bgra ? 0 : 2)]];
  };
  const painted = rgbAt([-30, terrain.heightAt(-30, 30), 30]), elsewhere = rgbAt([30, terrain.heightAt(30, 40), 40]);
  check('splat layers: the painted layer shows where it was painted, the first one elsewhere', !splatErr && painted[0] > painted[1] * 2 && elsewhere[1] > elsewhere[0] * 2,
    splatErr?.message ?? JSON.stringify({ painted, elsewhere }));
  px.set(sp);
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = y * bpr + x * 4, d = y * (W * 4 + 1) + 1 + x * 4;
      raw[d] = px[o + (bgra ? 2 : 0)];
      raw[d + 1] = px[o + 1];
      raw[d + 2] = px[o + (bgra ? 0 : 2)];
      raw[d + 3] = 255;
    }
  }
  writeFileSync(`${OUT}/terrain.png`, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// ---- fog: the shaders' fogFactor() against Fog.amount(). Unlit boxes through black fog are their color times
// (1 − amount); the same boxes without fog, colored that way on the CPU, must come out the same through the tonemap.
{
  const { Material, createCube } = engine;
  const device = renderer.device;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const s = new Scene();
  s.background = [0, 0, 0];
  s.sky.mode = 'gradient';
  const color: [number, number, number] = [0.8, 0.6, 0.4];
  const box = (name: string, y: number) => {
    const o = s.add(new GameObject(name));
    o.mesh = createCube(20);
    o.material = new Material(name, { baseColor: [...color, 1], unlit: true });
    o.transform.position = [0, y, -60];
    return o;
  };
  const level = box('Level', 0), high = box('High', 30);
  s.updateMatrices();
  const cam = new Camera();
  cam.position = [0, 0, 0];
  cam.target = [0, 0, -1];
  cam.aspect = W / H;
  cam.fovDeg = 80;
  cam.far = 1000;
  Object.assign(s.fog, { density: 0.01, color: [0, 0, 0], start: 10, heightFalloff: 0.02, height: -5, sky: 1 });
  const frame = async () => {
    renderer.render(s, cam, { time: 0 });
    const buf = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: buf, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(buf.getMappedRange()).slice();
    buf.destroy();
    return px;
  };
  const at = (px: Uint8Array, p: [number, number, number]) => {
    const [x, y] = cam.worldToScreen(p, W, H)!;
    const o = Math.round(y) * bpr + Math.round(x) * 4;
    const bgra = (fakeContext as any).format === 'bgra8unorm';
    return [px[o + (bgra ? 2 : 0)], px[o + 1], px[o + (bgra ? 0 : 2)]];
  };
  // The middle of each box's front face, and what the CPU says the fog takes there.
  const points: [number, number, number][] = [[0, 0, -50], [0, 30, -50]];
  const amounts = points.map((p) => {
    const d = Math.hypot(...p);
    return s.fog.amount(0, p[1] / d, d);
  });
  device.pushErrorScope('validation');
  const fogged = await frame();
  const skyFogged = at(fogged, [-300, 100, -400]);
  s.fog.density = 0;
  [level, high].forEach((o, i) => (o.material!.baseColor = [...color.map((c) => c * (1 - amounts[i])), 1] as [number, number, number, number]));
  const expected = await frame();
  const skyClear = at(expected, [-300, 100, -400]);
  const err = await device.popErrorScope();
  const diffs = points.map((p) => Math.max(...at(fogged, p).map((v, k) => Math.abs(v - at(expected, p)[k]))));
  check('fog: the GPU fades surfaces by the CPU\'s amount, level and looking up through the height falloff', !err && diffs.every((d) => d <= 2) && amounts[0] > amounts[1] && amounts[1] > 0.1,
    err?.message ?? JSON.stringify({ amounts, diffs, fogged: points.map((p) => at(fogged, p)), expected: points.map((p) => at(expected, p)) }));
  check('…and it covers the sky too', skyFogged.reduce((a, b) => a + b) < skyClear.reduce((a, b) => a + b) * 0.8, JSON.stringify({ skyFogged, skyClear }));
}

// ---- HDR skies: a .hdr panorama keeps radiance above 1, so a sky of 2 lights a matte floor four times as much as one
// of 0.5 (an 8-bit image tops out at 1), and a moon of 40 stays a bright disc. A low exposure keeps them all short of
// the tone curve's shoulder.
{
  const { Material, Texture, createPlane, decodeHDR, encodeHDR } = engine;
  const device = renderer.device;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const panorama = (level: number) => {
    const w = 64, h = 32, data = new Float32Array(w * h * 4);
    for (let i = 0; i < w * h; i++) data.set([level, level, level, 1], i * 4);
    // The moon toward (0, 0.5, −1): u = 0.5, v = acos(0.447) / π.
    for (let y = 10; y <= 12; y++) for (let x = 31; x <= 33; x++) data.set([40, 40, 38, 1], (y * w + x) * 4);
    // Through the file format, as an imported panorama would come.
    const img = decodeHDR(encodeHDR({ width: w, height: h, data }));
    const t = new Texture({ width: w, height: h } as ImageBitmap, `sky ${level}`);
    t.hdr = img;
    return t;
  };
  const s = new Scene();
  s.ambientIntensity = 0;
  s.exposure = 0.15;
  Object.assign(s.sky, { mode: 'image', intensity: 1, lighting: 1, rotation: 0 });
  const floor = s.add(new GameObject('Floor'));
  floor.mesh = createPlane(40);
  floor.material = new Material('Matte', { baseColor: [0.5, 0.5, 0.5, 1], roughness: 1 });
  s.updateMatrices();
  const cam = new Camera();
  cam.position = [0, 2, 5];
  cam.target = [0, 1.5, -10];
  cam.aspect = W / H;
  cam.fovDeg = 80;
  cam.far = 1000;
  const frame = async () => {
    renderer.render(s, cam, { time: 0 });
    const buf = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: buf, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(buf.getMappedRange()).slice();
    buf.destroy();
    return px;
  };
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const at = (px: Uint8Array, p: [number, number, number]) => {
    const [x, y] = cam.worldToScreen(p, W, H)!;
    const o = Math.round(y) * bpr + Math.round(x) * 4;
    return [px[o + (bgra ? 2 : 0)], px[o + 1], px[o + (bgra ? 0 : 2)]];
  };
  const ground: [number, number, number] = [0, 0, -2];
  const sky: [number, number, number] = [-100, 30, -100];
  const moon: [number, number, number] = [0, 2 + 50 * 0.447, 5 - 50 * 0.894];
  device.pushErrorScope('validation');
  s.sky.texture = panorama(0.5);
  const dim = await frame();
  s.sky.texture = panorama(2);
  const bright = await frame();
  const err = await device.popErrorScope();
  const sum = (c: number[]) => c.reduce((a, b) => a + b);
  // Exposure and ACES are applied to both, so compare the floor's display values loosely: four times the light is well
  // past "a little brighter".
  check('an .hdr sky lights by its real radiance: a sky of 2 lights the floor far more than one of 0.5', !err && sum(at(bright, ground)) > sum(at(dim, ground)) * 1.6,
    err?.message ?? JSON.stringify({ dim: at(dim, ground), bright: at(bright, ground) }));
  check('…and shows brighter than an 8-bit sky\'s white could be lit at intensity 1', sum(at(bright, sky)) > sum(at(dim, sky)) * 1.4, JSON.stringify({ dim: at(dim, sky), bright: at(bright, sky) }));
  check('…with the moon a bright disc in it', Math.min(...at(bright, moon)) > 230, JSON.stringify(at(bright, moon)));
}

// ---- levels of detail: a field of spheres going off into the distance draws far fewer triangles with lod on, and
// looks the same (each level is only used where it's small on screen).
{
  const { Material, Light, MeshRenderer, createSphere } = engine;
  const device = renderer.device;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const s = new Scene();
  s.ambientIntensity = 0.3;
  const sun = s.add(new GameObject('Sun'));
  sun.light = new Light('directional', [1, 1, 1], 2);
  sun.light.castShadows = true;
  sun.transform.rotation = quat.lookRotation(vec3.normalize([0.3, -1, -0.4]));
  const ball = createSphere(1, 64, 32);
  const renderers: InstanceType<typeof MeshRenderer>[] = [];
  for (let z = 0; z < 20; z++) for (let x = -4; x <= 4; x++) {
    const o = s.add(new GameObject(`Ball ${x} ${z}`));
    o.mesh = ball;
    o.material = new Material('Ball', { baseColor: [0.8, 0.3, 0.2, 1], roughness: 0.6 });
    o.transform.position = [x * 4, 0, -z * 8];
    renderers.push(o.getComponent(MeshRenderer)!);
  }
  s.updateMatrices();
  const cam = new Camera();
  cam.position = [0, 3, 12];
  cam.target = [0, 0, -40];
  cam.aspect = W / H;
  cam.far = 400;
  const frame = async () => {
    const stats = { ...renderer.render(s, cam, { time: 0 }) };
    const buf = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: buf, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(buf.getMappedRange()).slice();
    buf.destroy();
    return { stats, px };
  };
  device.pushErrorScope('validation');
  const full = await frame();
  for (const r of renderers) r.lod = true;
  const lod = await frame();
  const err = await device.popErrorScope();
  // Pixels that differ visibly (more than 24 in some channel) between the two frames.
  let differing = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = y * bpr + x * 4;
    if (Math.max(Math.abs(full.px[o] - lod.px[o]), Math.abs(full.px[o + 1] - lod.px[o + 1]), Math.abs(full.px[o + 2] - lod.px[o + 2])) > 24) differing++;
  }
  check('levels of detail: a field of spheres draws far fewer triangles, without errors', !err && lod.stats.triangles < full.stats.triangles * 0.5,
    err?.message ?? `${full.stats.triangles} → ${lod.stats.triangles} triangles, ${full.stats.drawCalls} → ${lod.stats.drawCalls} draws`);
  check('…and looks nearly the same', differing < W * H * 0.01, `${differing} pixels differ`);
}

// ---- KTX2 textures: each fixture (four flat quadrants: red, green, blue, white from the top left) through the device's
// compressed format, then through the RGBA fallback, lands on screen in the right places.
{
  const { Material, Texture, createPlane, setTextureTranscoder, createBasisTranscoder, basisFactory } = engine;
  const { createRequire } = await import('node:module');
  const root = new URL('../..', import.meta.url).pathname;
  setTextureTranscoder(() => createBasisTranscoder(basisFactory(readFileSync(`${root}public/basis/basis_transcoder.js`, 'utf8'), createRequire(import.meta.url)), readFileSync(`${root}public/basis/basis_transcoder.wasm`)));
  const device = renderer.device;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const s = new Scene();
  s.background = [0, 0, 0];
  const quad = s.add(new GameObject('Quad'));
  quad.mesh = createPlane(2);
  quad.transform.setEulerDeg(90, 0, 0);
  s.updateMatrices();
  const cam = new Camera();
  cam.position = [0, 0, 2.2];
  cam.target = [0, 0, 0];
  cam.aspect = W / H;
  cam.fovDeg = 60;
  const bgra = (fakeContext as any).format === 'bgra8unorm';
  const shot = async (tex: InstanceType<typeof Texture>) => {
    quad.material = new Material('KTX2', { unlit: true });
    quad.material.baseColorTexture = tex;
    renderer.render(s, cam, { time: 0 });
    const buf = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: buf, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(buf.getMappedRange()).slice();
    buf.destroy();
    // The quad's corners: (−1, 1) top left … in its plane, rotated to face the camera.
    return [[-0.5, 0.5], [0.5, 0.5], [-0.5, -0.5], [0.5, -0.5]].map(([x, y]) => {
      const [sx, sy] = cam.worldToScreen([x, y, 0], W, H)!;
      const o = Math.round(sy) * bpr + Math.round(sx) * 4;
      return [px[o + (bgra ? 2 : 0)], px[o + 1], px[o + (bgra ? 0 : 2)]];
    });
  };
  // Display values: unlit, tone mapped. Just check each quadrant's dominant channel (white: all high).
  const looksRight = (q: number[][]) => q[0][0] > q[0][1] * 2 && q[1][1] > q[1][0] * 2 && q[2][2] > q[2][0] * 2 && Math.min(...q[3]) > 150;
  const results: Record<string, unknown> = { device: renderer.compressedFormat };
  let ok = true;
  device.pushErrorScope('validation');
  for (const name of ['etc1s', 'uastc']) {
    const bytes = new Uint8Array(readFileSync(`${root}tests/fixtures/quadrants-${name}.ktx2`));
    const compressed = await Texture.fromKTX2(bytes, name);
    const native = await shot(compressed);
    const fallback = await Texture.fromKTX2(bytes, `${name} rgba`);
    (renderer as any).compressedFormat = 'rgba8';
    const rgba = await shot(fallback);
    (renderer as any).compressedFormat = results.device;
    results[name] = { native, rgba, uploaded: compressed.gpu?.format, fallback: fallback.gpu?.format, levels: compressed.gpu?.mipLevelCount };
    ok &&= looksRight(native) && looksRight(rgba) && compressed.gpu?.mipLevelCount === 7;
  }
  const err = await device.popErrorScope();
  check(`KTX2 textures upload compressed (${renderer.compressedFormat} here) and as RGBA, all mips from the file, quadrants in place`, ok && !err, err?.message ?? JSON.stringify(results));
}

// ---- LOD groups: one level drawn at a time, picked by size on screen
{
  const { Material, createSphere, createCube } = engine;
  const s = new Scene();
  const group = s.add(new GameObject('Rock'));
  group.attachComponent(new engine.LODGroup({ levels: [0.25, 0.1], cull: true }));
  for (const [i, mesh] of [createSphere(1, 48, 24), createCube(1.6)].entries()) {
    const o = group.add(new GameObject(`LOD${i}`));
    o.mesh = mesh;
    o.material = new Material('m');
  }
  s.updateMatrices();
  const cam = new Camera();
  cam.aspect = W / H;
  cam.fovDeg = 60;
  cam.far = 1000;
  const view = (z: number) => {
    cam.position = [0, 0, z];
    cam.target = [0, 0, 0];
    return { ...renderer.render(s, cam, { time: 0 }) };
  };
  const near = view(5), far = view(20), gone = view(500);
  check('an LOD group draws its detailed level near, the coarse one farther, none beyond (cull)', near.instances === 1 && near.triangles === 2208 && far.instances === 1 && far.triangles === 12 && gone.instances === 0,
    JSON.stringify([near, far, gone].map((x) => [x.instances, x.triangles])));
}

// ---- GPU culling (meshCulling.ts) draws exactly what the CPU path draws: the same slots per mesh for the camera and for
// every shadow cascade, levels of detail included, and the same pixels.
if (gpuCullingAvailable) {
  const { Material, Light, MeshRenderer, createSphere, createCube } = engine;
  const device = renderer.device;
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const s = new Scene();
  s.ambientIntensity = 0.3;
  const sun = s.add(new GameObject('Sun'));
  sun.light = new Light('directional', [1, 1, 1], 2);
  sun.light.castShadows = true;
  sun.transform.rotation = quat.lookRotation(vec3.normalize([0.3, -1, -0.4]));
  const ball = createSphere(1, 48, 24), box = createCube(1.5);
  for (let z = 0; z < 16; z++) for (let x = -6; x <= 6; x++) {
    const o = s.add(new GameObject(`Thing ${x} ${z}`));
    o.mesh = (x + z) % 3 ? ball : box;
    // Two looks: groups of well over GPU_GROUP_MIN, so both the camera's and the shadows' batches are culled on the GPU.
    o.material = new Material('m', { baseColor: [0.8, z % 2 ? 0.3 : 0.6, 0.2, 1], roughness: 0.6 });
    o.getComponent(MeshRenderer)!.lod = (x + z) % 2 === 0;
    o.getComponent(MeshRenderer)!.castShadows = x % 4 !== 0;
    o.transform.position = [x * 4, 0, -z * 7];
  }
  s.updateMatrices();
  const cam = new Camera();
  cam.position = [6, 4, 14];
  cam.target = [0, 0, -40];
  cam.aspect = W / H;
  cam.far = 300;
  const pixels = async () => {
    const buf = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: current! }, { buffer: buf, bytesPerRow: bpr }, [W, H]);
    device.queue.submit([e.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(buf.getMappedRange()).slice();
    buf.destroy();
    return px;
  };
  const read = async (src: GPUBuffer, bytes: number) => {
    const buf = device.createBuffer({ size: Math.ceil(bytes / 4) * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyBufferToBuffer(src, 0, buf, 0, Math.ceil(bytes / 4) * 4);
    device.queue.submit([e.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const out = new Uint32Array(buf.getMappedRange().slice(0));
    buf.destroy();
    return out;
  };
  // What each view draws, as "mesh → sorted slots": meshes by identity (each level of detail is a mesh of its own).
  const ids = new Map<unknown, number>();
  const id = (m: unknown) => (ids.has(m) ? ids.get(m)! : (ids.set(m, ids.size), ids.size - 1));
  const describe = (groups: [unknown, number[]][]) => {
    const by = new Map<number, number[]>();
    for (const [mesh, slots] of groups) by.set(id(mesh), [...(by.get(id(mesh)) ?? []), ...slots]);
    return [...by].filter(([, v]) => v.length).sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v.sort((x, y) => x - y).join(',')}`).join(' | ');
  };
  device.pushErrorScope('validation');
  // Slot for slot against the CPU path: without occlusion culling (its own block below).
  renderer.occlusionCulling = false;
  renderer.gpuCulling = false;
  renderer.render(s, cam, { time: 0 });
  const cpuPixels = await pixels();
  const list = (renderer as any).drawList;
  const cpuViews = [list.main, ...list.shadows].map((batches: { mesh: unknown; first: number; count: number }[]) =>
    describe(batches.map((b) => [b.mesh, Array.from(list.instances.subarray(b.first, b.first + b.count)) as number[]])));
  renderer.gpuCulling = true;
  renderer.render(s, cam, { time: 0 });
  const gpuPixels = await pixels();
  const frame = (renderer as any).gpuCull;
  const t = frame.tables;
  // Early main batches, late ones, then each shadow view's (meshCulling.ts).
  const draws = 2 * t.main.length + frame.shadowViews * t.shadow.length;
  const args = await read(frame.args, draws * 20);
  const out = await read(frame.out, (2 * t.mainSize + frame.shadowViews * t.shadowStride) * 4);
  const slotsOf = (argIndex: number) => Array.from(out.subarray(args[argIndex * 5 + 4], args[argIndex * 5 + 4] + args[argIndex * 5 + 1]));
  // What that frame drew: the large groups from the GPU's regions, the small ones still from the CPU list.
  const cpuPart = (batches: { mesh: unknown; first: number; count: number }[]): [unknown, number[]][] =>
    batches.map((b) => [b.mesh, Array.from(list.instances.subarray(b.first, b.first + b.count)) as number[]]);
  const gpuViews = [
    describe([...cpuPart(list.main), ...t.main.map((b: { mesh: unknown }, i: number) => [b.mesh, slotsOf(i)] as [unknown, number[]])]),
    ...Array.from({ length: frame.shadowViews }, (_, v) =>
      describe([...cpuPart(list.shadows[v]), ...t.shadow.map((b: { mesh: unknown }, i: number) => [b.mesh, slotsOf(2 * t.main.length + v * t.shadow.length + i)] as [unknown, number[]])])),
  ];
  check('the comparison covers both: batches culled on the GPU for the camera and the shadows', t.main.length > 0 && t.shadow.length > 0, JSON.stringify([t.main.length, t.shadow.length]));
  const err = await device.popErrorScope();
  let worst = 0, differing = 0;
  for (let i = 0; i < cpuPixels.length; i++) {
    const d = Math.abs(cpuPixels[i] - gpuPixels[i]);
    worst = Math.max(worst, d);
    if (d > 2) differing++;
  }
  const same = cpuViews.length === gpuViews.length && cpuViews.every((v: string, i: number) => v === gpuViews[i]);
  check(`GPU culling draws the same slots per mesh as the CPU path, for the camera and ${gpuViews.length - 1} shadow views (levels of detail included)`, !err && same && cpuViews[0].length > 0,
    err?.message ?? JSON.stringify({ cpu: cpuViews.map((v: string) => v.slice(0, 120)), gpu: gpuViews.map((v: string) => v.slice(0, 120)) }));
  check('…and the same picture', differing === 0, `${differing} values differ (worst ${worst})`);
  renderer.gpuCulling = false;
  renderer.occlusionCulling = true;

  // ---- occlusion culling: a wall hides the middle of a row of boxes; with it on, those boxes aren't drawn, the picture
  // stays the same, and the ones beside the wall still are.
  const o = new Scene();
  o.ambientIntensity = 0.4;
  const light = o.add(new GameObject('Sun'));
  light.light = new Light('directional', [1, 1, 1], 2);
  light.transform.rotation = quat.lookRotation(vec3.normalize([0.2, -0.6, -1]));
  const wall = o.add(new GameObject('Wall'));
  wall.mesh = createCube(1);
  wall.material = new Material('wall', { baseColor: [0.6, 0.6, 0.7, 1] });
  wall.transform.position = [0, 0, 0];
  wall.transform.scale = [12, 8, 0.5];
  const crate = createCube(1);
  for (let k = 0; k < 40; k++) {
    const b = o.add(new GameObject(`Box ${k}`));
    b.mesh = crate;
    b.material = new Material('box', { baseColor: [0.8, 0.4, 0.2, 1] });
    b.transform.position = [(k - 19.5) * 0.9, 0, -6];
  }
  o.updateMatrices();
  const ocam = new Camera();
  ocam.position = [0, 0.5, 9];
  ocam.target = [0, 0, -6];
  ocam.aspect = W / H;
  ocam.fovDeg = 70;
  ocam.far = 100;
  renderer.gpuCulling = true;
  device.pushErrorScope('validation');
  renderer.occlusionCulling = false;
  renderer.render(o, ocam, { time: 0 });
  const allPixels = await pixels();
  renderer.occlusionCulling = true;
  // Twice: the first frame tests everything late (nothing was seen yet), the second draws early what the first saw.
  renderer.render(o, ocam, { time: 0 });
  renderer.render(o, ocam, { time: 0 });
  const occPixels = await pixels();
  const of = (renderer as any).gpuCull;
  const ot = of.tables;
  const odraws = 2 * ot.main.length + of.shadowViews * ot.shadow.length;
  const oargs = await read(of.args, odraws * 20 + 4);
  const early = ot.main.reduce((n: number, _: unknown, i: number) => n + oargs[i * 5 + 1], 0);
  const late = ot.main.reduce((n: number, _: unknown, i: number) => n + oargs[(ot.main.length + i) * 5 + 1], 0);
  const hiddenCount = oargs[odraws * 5];
  const oerr = await device.popErrorScope();
  let odiff = 0;
  for (let i = 0; i < allPixels.length; i++) if (Math.abs(allPixels[i] - occPixels[i]) > 2) odiff++;
  check('occlusion culling: the boxes behind the wall aren\'t drawn, the ones beside it are, the frame draws what it saw early', !oerr && hiddenCount >= 10 && early + late > 0 && early + late + hiddenCount <= 40 && early >= late,
    oerr?.message ?? JSON.stringify({ early, late, hidden: hiddenCount }));
  check('…and the picture is the same as without it', odiff === 0, `${odiff} values differ`);
  // With TAA the main pass has one sample: the pyramid is built from the plain depth texture.
  o.post.antialiasing = 'taa';
  device.pushErrorScope('validation');
  for (let k = 0; k < 3; k++) renderer.render(o, ocam, { time: k / 60 });
  const tf = (renderer as any).gpuCull;
  const targs = await read(tf.args, (2 * tf.tables.main.length + tf.shadowViews * tf.tables.shadow.length) * 20 + 4);
  const terr = await device.popErrorScope();
  check('…and with TAA (a single-sample depth for the pyramid)', !terr && targs[(2 * tf.tables.main.length + tf.shadowViews * tf.tables.shadow.length) * 5] >= 10,
    terr?.message ?? String(targs[(2 * tf.tables.main.length + tf.shadowViews * tf.tables.shadow.length) * 5]));
  o.post.antialiasing = 'msaa';
  renderer.gpuCulling = false;
} else console.log('skip: no indirect-first-instance, GPU culling isn\'t used here');

await new Promise((r) => setTimeout(r, 100));
check('no uncaptured GPU errors', errors.length === 0, errors.join(' | '));
console.log(failures ? `${failures} FAILURE(S)` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
