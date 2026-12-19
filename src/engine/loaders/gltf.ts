import { GameObject } from '../scene';
import { Mesh, computeNormals } from '../mesh';
import { Material, Texture } from '../material';
import { Light } from '../light';
import { CameraComponent } from '../camera';
import { mat4 } from '../math';
import { Skin, MAX_INFLUENCES, relativePath } from '../skin';
import { MorphTargets } from '../morph';
import { AnimationClip, type AnimatedProperty, type AnimationChannel } from '../animation';
import { Animator } from '../animator';
import { MeshRenderer } from '../meshRenderer';
import { LODGroup } from '../lodGroup';
import { VERTEX_STRIDE_FLOATS } from '../mesh';
import { mimeFromName, type ResourceResolver } from './resources';
import { decodeMeshopt } from './meshopt';

// glTF 2.0 loader (.gltf + .bin + images, or binary .glb).
// Supported: node hierarchy, TRS/matrix transforms, triangle primitives,
// metallic-roughness materials with base color, normal, metallic-roughness,
// occlusion and emissive textures (TEXCOORD_0 only), alpha mask,
// double-sided, cameras, KHR_lights_punctual, KHR_materials_emissive_strength,
// skins (JOINTS_0 / WEIGHTS_0: four joints per vertex), morph targets (POSITION
// and NORMAL offsets; target names from the mesh's extras.targetNames) and
// animations of node translation, rotation, scale and morph weights (into an
// Animator on the root).
// Not supported: Draco/meshopt compression, morphed tangents and UVs.

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const COMPONENT_COUNT: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const COMPONENT_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const UNSUPPORTED_REQUIRED = ['KHR_draco_mesh_compression'];

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

interface Primitive {
  mesh: Mesh;
  material: Material;
  /** Skinned primitives: MAX_INFLUENCES joint indices and weights per vertex, until the skin is made. */
  joints?: Uint16Array<ArrayBuffer>;
  weights?: Float32Array<ArrayBuffer>;
}

const ANIMATED: Record<string, AnimatedProperty> = { translation: 'position', rotation: 'rotation', scale: 'scale' };

export async function loadGLTF(data: ArrayBuffer, name: string, resolve: ResourceResolver): Promise<GameObject> {
  let json: Json;
  let glbBin: ArrayBuffer | null = null;

  const header = new DataView(data, 0, Math.min(12, data.byteLength));
  if (data.byteLength >= 12 && header.getUint32(0, true) === GLB_MAGIC) {
    const view = new DataView(data);
    const length = view.getUint32(8, true);
    let offset = 12;
    while (offset < length) {
      const chunkLength = view.getUint32(offset, true);
      const chunkType = view.getUint32(offset + 4, true);
      const start = offset + 8;
      if (chunkType === CHUNK_JSON) json = JSON.parse(new TextDecoder().decode(new Uint8Array(data, start, chunkLength)));
      else if (chunkType === CHUNK_BIN && !glbBin) glbBin = data.slice(start, start + chunkLength);
      offset = start + chunkLength;
    }
    if (!json) throw new Error('GLB file has no JSON chunk');
  } else {
    json = JSON.parse(new TextDecoder().decode(data));
  }

  if (!json.asset || !String(json.asset.version ?? '').startsWith('2')) {
    throw new Error('Only glTF 2.0 assets are supported');
  }
  const required: string[] = json.extensionsRequired ?? [];
  const blocked = required.filter((e) => UNSUPPORTED_REQUIRED.includes(e));
  if (blocked.length) throw new Error(`Unsupported required glTF extension(s): ${blocked.join(', ')}`);

  // --- Buffers --------------------------------------------------------------
  const buffers: ArrayBuffer[] = await Promise.all(
    (json.buffers ?? []).map(async (b: Json, i: number) => {
      // EXT_meshopt_compression: a fallback buffer (for loaders without the extension) is never read, and a placeholder
      // without a URI past the GLB chunk only gives compressed views a place to say they live.
      if (b.extensions?.EXT_meshopt_compression?.fallback === true) return new ArrayBuffer(0);
      if (b.uri === undefined) {
        if (i > 0 && json.extensionsUsed?.includes('EXT_meshopt_compression')) return new ArrayBuffer(0);
        if (!glbBin) throw new Error('Buffer without URI but no GLB binary chunk');
        return glbBin;
      }
      if (String(b.uri).startsWith('data:')) return (await fetch(b.uri)).arrayBuffer();
      return resolve(b.uri);
    }),
  );

  // Compressed buffer views decode into buffers of their own, so everything below reads them like any other.
  for (const bv of json.bufferViews ?? []) {
    const ext = bv.extensions?.EXT_meshopt_compression;
    if (!ext) continue;
    const source = new Uint8Array(buffers[ext.buffer], ext.byteOffset ?? 0, ext.byteLength);
    const decoded = decodeMeshopt(source, ext.count, ext.byteStride, ext.mode, ext.filter ?? 'NONE');
    bv.buffer = buffers.push(decoded.buffer) - 1;
    bv.byteOffset = 0;
    bv.byteLength = decoded.byteLength;
  }

  const bufferViewBytes = (index: number): Uint8Array => {
    const bv = json.bufferViews[index];
    return new Uint8Array(buffers[bv.buffer], bv.byteOffset ?? 0, bv.byteLength);
  };

  // --- Accessors ------------------------------------------------------------
  const readAccessor = (index: number, asIndices = false): Float32Array | Uint32Array => {
    const acc = json.accessors[index];
    const comps = COMPONENT_COUNT[acc.type];
    const count: number = acc.count;
    const out = asIndices ? new Uint32Array(count * comps) : new Float32Array(count * comps);
    if (acc.bufferView !== undefined) {
      const bv = json.bufferViews[acc.bufferView];
      const compSize = COMPONENT_SIZE[acc.componentType];
      const stride: number = bv.byteStride ?? compSize * comps;
      const view = new DataView(buffers[bv.buffer], (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0));
      const norm = !!acc.normalized && !asIndices;
      for (let i = 0; i < count; i++) {
        for (let c = 0; c < comps; c++) {
          const off = i * stride + c * compSize;
          let v: number;
          switch (acc.componentType) {
            case 5126: v = view.getFloat32(off, true); break;
            case 5125: v = view.getUint32(off, true); break;
            case 5123: v = view.getUint16(off, true); if (norm) v /= 65535; break;
            case 5122: v = view.getInt16(off, true); if (norm) v = Math.max(v / 32767, -1); break;
            case 5121: v = view.getUint8(off); if (norm) v /= 255; break;
            case 5120: v = view.getInt8(off); if (norm) v = Math.max(v / 127, -1); break;
            default: throw new Error(`Unknown accessor component type ${acc.componentType}`);
          }
          out[i * comps + c] = v;
        }
      }
    }
    if (acc.sparse) {
      const sp = acc.sparse;
      const idxView = bufferViewBytes(sp.indices.bufferView);
      const idxData = new DataView(idxView.buffer, idxView.byteOffset + (sp.indices.byteOffset ?? 0));
      const valView = bufferViewBytes(sp.values.bufferView);
      const valData = new DataView(valView.buffer, valView.byteOffset + (sp.values.byteOffset ?? 0));
      const idxSize = COMPONENT_SIZE[sp.indices.componentType];
      for (let i = 0; i < sp.count; i++) {
        const target =
          idxSize === 1 ? idxData.getUint8(i) : idxSize === 2 ? idxData.getUint16(i * 2, true) : idxData.getUint32(i * 4, true);
        for (let c = 0; c < comps; c++) {
          // Sparse values: only float support (the common case for morph-free assets).
          out[target * comps + c] = acc.componentType === 5126 ? valData.getFloat32((i * comps + c) * 4, true) : out[target * comps + c];
        }
      }
    }
    return out;
  };

  // --- Images & textures ----------------------------------------------------
  const imageCache = new Map<number, Promise<Texture | null>>();
  const loadImage = (index: number): Promise<Texture | null> => {
    let p = imageCache.get(index);
    if (!p) {
      const img = json.images[index];
      p = (async () => {
        try {
          let bytes: ArrayBuffer;
          let mime: string = img.mimeType ?? '';
          if (img.bufferView !== undefined) {
            bytes = bufferViewBytes(img.bufferView).slice().buffer as ArrayBuffer;
          } else if (String(img.uri).startsWith('data:')) {
            bytes = await (await fetch(img.uri)).arrayBuffer();
          } else {
            bytes = await resolve(img.uri);
            mime ||= mimeFromName(img.uri);
          }
          const name = img.name ?? img.uri ?? `image${index}`;
          if (mime === 'image/ktx2' || /\.ktx2$/i.test(String(img.uri ?? ''))) return await Texture.fromKTX2(new Uint8Array(bytes), name);
          return await Texture.fromBlob(new Blob([bytes], { type: mime }), name);
        } catch (err) {
          console.warn(`glTF: failed to load image ${index}`, err);
          return null;
        }
      })();
      imageCache.set(index, p);
    }
    return p;
  };
  const loadTexture = async (info: Json): Promise<Texture | null> => {
    if (!info) return null;
    const tex = json.textures?.[info.index];
    // KHR_texture_basisu: the KTX2 image (the plain `source`, if any, is a fallback for loaders without it).
    const source = tex?.extensions?.KHR_texture_basisu?.source ?? tex?.source;
    if (source === undefined) return null;
    return loadImage(source);
  };

  // --- Materials ------------------------------------------------------------
  const materials: Material[] = await Promise.all(
    (json.materials ?? []).map(async (m: Json, i: number) => {
      const mat = new Material(m.name ?? `${name}_material${i}`);
      const pbr = m.pbrMetallicRoughness ?? {};
      if (pbr.baseColorFactor) mat.baseColor = [...pbr.baseColorFactor] as Material['baseColor'];
      mat.metallic = pbr.metallicFactor ?? 1;
      mat.roughness = pbr.roughnessFactor ?? 1;
      [mat.baseColorTexture, mat.metallicRoughnessTexture, mat.normalTexture, mat.occlusionTexture, mat.emissiveTexture] = await Promise.all([
        loadTexture(pbr.baseColorTexture),
        loadTexture(pbr.metallicRoughnessTexture),
        loadTexture(m.normalTexture),
        loadTexture(m.occlusionTexture),
        loadTexture(m.emissiveTexture),
      ]);
      mat.normalScale = m.normalTexture?.scale ?? 1;
      mat.occlusionStrength = m.occlusionTexture?.strength ?? 1;
      if (m.emissiveFactor) mat.emissive = [...m.emissiveFactor] as Material['emissive'];
      mat.emissiveStrength = m.extensions?.KHR_materials_emissive_strength?.emissiveStrength ?? 1;
      if (m.alphaMode === 'MASK') mat.alphaCutoff = m.alphaCutoff ?? 0.5;
      else if (m.alphaMode === 'BLEND') mat.blend = 'alpha';
      mat.doubleSided = !!m.doubleSided;
      mat.unlit = !!m.extensions?.KHR_materials_unlit;
      return mat;
    }),
  );
  let defaultMaterial: Material | null = null;
  const getDefaultMaterial = () => (defaultMaterial ??= new Material(`${name}_default`, { metallic: 0, roughness: 0.6 }));

  // --- Meshes ---------------------------------------------------------------
  // Skinned meshes aren't shared: each skin's joint paths start at the object that draws it.
  const meshCache = new Map<number, Primitive[]>();
  const getMesh = (index: number, skinned: boolean): Primitive[] => {
    let prims = skinned ? undefined : meshCache.get(index);
    if (prims) return prims;
    const m = json.meshes[index];
    prims = [];
    (m.primitives as Json[]).forEach((p, pi) => {
      const mode = p.mode ?? 4;
      if (mode !== 4) {
        console.warn(`glTF: skipping primitive with mode ${mode} (only triangles are supported)`);
        return;
      }
      if (p.attributes.POSITION === undefined) return;
      const positions = readAccessor(p.attributes.POSITION) as Float32Array;
      const indices = p.indices !== undefined ? (readAccessor(p.indices, true) as Uint32Array) : null;
      const idx = indices ?? Uint32Array.from({ length: positions.length / 3 }, (_, i) => i);
      const normals = p.attributes.NORMAL !== undefined ? (readAccessor(p.attributes.NORMAL) as Float32Array) : computeNormals(positions, idx);
      const uvs = p.attributes.TEXCOORD_0 !== undefined ? (readAccessor(p.attributes.TEXCOORD_0) as Float32Array) : null;
      const meshName = `${m.name ?? `${name}_mesh${index}`}${m.primitives.length > 1 ? `_${pi}` : ''}`;
      const prim: Primitive = {
        mesh: Mesh.fromArrays(meshName, positions, normals, uvs, idx),
        material: p.material !== undefined ? materials[p.material] : getDefaultMaterial(),
      };
      const targets: Json[] = p.targets ?? [];
      if (targets.length) {
        const vertexCount = positions.length / 3;
        const read = (index: number | undefined) => {
          if (index === undefined) return null;
          const a = readAccessor(index) as Float32Array;
          return a.length === positions.length ? a : null;
        };
        const names: unknown = m.extras?.targetNames;
        prim.mesh.morph = new MorphTargets(
          Array.isArray(names) ? names.map(String) : [],
          targets.map((t) => read(t.POSITION) ?? new Float32Array(vertexCount * 3)),
          targets.map((t) => read(t.NORMAL)),
          vertexCount,
          Array.isArray(m.weights) ? m.weights : [],
        );
      }
      if (skinned && p.attributes.JOINTS_0 !== undefined && p.attributes.WEIGHTS_0 !== undefined) {
        const joints = readAccessor(p.attributes.JOINTS_0);
        const weights = readAccessor(p.attributes.WEIGHTS_0) as Float32Array;
        if (joints.length === (positions.length / 3) * MAX_INFLUENCES && weights.length === joints.length) {
          prim.joints = Uint16Array.from(joints);
          prim.weights = Float32Array.from(weights);
        }
      }
      prims!.push(prim);
    });
    if (!skinned) meshCache.set(index, prims);
    return prims;
  };

  // --- Lights ---------------------------------------------------------------
  const lightDefs: Json[] = json.extensions?.KHR_lights_punctual?.lights ?? [];
  const makeLight = (index: number): Light | null => {
    const def = lightDefs[index];
    if (!def) return null;
    const type = def.type === 'directional' ? 'directional' : def.type === 'spot' ? 'spot' : 'point';
    const light = new Light(type, def.color ? [...def.color] as Light['color'] : [1, 1, 1], def.intensity ?? 1);
    if (def.range) light.range = def.range;
    if (type === 'spot') {
      light.innerAngle = ((def.spot?.innerConeAngle ?? 0) * 180) / Math.PI;
      light.outerAngle = ((def.spot?.outerConeAngle ?? Math.PI / 4) * 180) / Math.PI;
    }
    if (type === 'directional') light.castShadows = true;
    return light;
  };

  // --- Cameras --------------------------------------------------------------
  const makeCamera = (index: number): CameraComponent | null => {
    const def = json.cameras?.[index];
    if (!def) return null;
    if (def.type === 'orthographic') {
      const o = def.orthographic ?? {};
      return new CameraComponent({ projection: 'orthographic', orthoSize: o.ymag ?? 5, near: o.znear ?? 0.1, far: o.zfar ?? 500 });
    }
    const p = def.perspective ?? {};
    // zfar is optional (infinite projection); use a large finite far plane instead.
    return new CameraComponent({ fovDeg: ((p.yfov ?? 1) * 180) / Math.PI, near: p.znear ?? 0.1, far: p.zfar ?? 1000 });
  };

  // --- Nodes ----------------------------------------------------------------
  const nodeObjects = new Map<number, GameObject>();
  // Objects drawing a skinned primitive, with its skin, made once the whole hierarchy exists.
  const skinned: { obj: GameObject; prim: Primitive; skin: number }[] = [];
  const buildNode = (index: number, depth: number): GameObject => {
    if (depth > 256) throw new Error('glTF node hierarchy too deep (cycle?)');
    const n = json.nodes[index];
    const obj = new GameObject(n.name ?? `Node ${index}`);
    nodeObjects.set(index, obj);
    if (n.matrix) {
      const { t, r, s } = mat4.decompose(new Float32Array(n.matrix));
      obj.transform.position = t;
      obj.transform.rotation = r;
      obj.transform.scale = s;
    } else {
      if (n.translation) obj.transform.position = [...n.translation] as GameObject['transform']['position'];
      if (n.rotation) obj.transform.rotation = [...n.rotation] as GameObject['transform']['rotation'];
      if (n.scale) obj.transform.scale = [...n.scale] as GameObject['transform']['scale'];
    }
    if (n.mesh !== undefined) {
      const skin = n.skin !== undefined && json.skins?.[n.skin] ? (n.skin as number) : -1;
      const prims = getMesh(n.mesh, skin >= 0);
      const place = (o: GameObject, p: Primitive) => {
        o.mesh = p.mesh;
        o.material = p.material;
        const r = o.getComponent(MeshRenderer)!;
        r.syncMorphWeights();
        // A node's weights override its mesh's.
        if (Array.isArray(n.weights)) n.weights.forEach((w: unknown, i: number) => i < r.morphWeights.length && Number.isFinite(w) && (r.morphWeights[i] = w as number));
        if (p.joints) skinned.push({ obj: o, prim: p, skin });
      };
      if (prims.length === 1) {
        place(obj, prims[0]);
      } else {
        prims.forEach((p, i) => {
          const child = new GameObject(`${obj.name} [${i}]`);
          place(child, p);
          obj.add(child);
        });
      }
    }
    const lightIndex = n.extensions?.KHR_lights_punctual?.light;
    if (lightIndex !== undefined) obj.light = makeLight(lightIndex);
    if (n.camera !== undefined) obj.camera = makeCamera(n.camera);
    for (const c of n.children ?? []) obj.add(buildNode(c, depth + 1));
    const lods: unknown = n.extensions?.MSFT_lod?.ids;
    if (Array.isArray(lods) && lods.length) makeLodGroup(obj, n, lods.filter((i): i is number => typeof i === 'number' && !!json.nodes[i]), depth);
    return obj;
  };

  // MSFT_lod: the node is an LODGroup. What it drew (its mesh and its children) moves into a first child, LOD0, and each
  // listed node becomes the next level, at the group's place (its own transform is the group's). MSFT_screencoverage
  // gives each level's smallest size, used as the LODGroup's screen sizes, with culling below the last.
  const makeLodGroup = (obj: GameObject, n: Json, ids: number[], depth: number) => {
    const base = new GameObject('LOD0');
    for (const c of [...obj.children]) base.add(c);
    const renderer = obj.getComponent(MeshRenderer);
    if (renderer) {
      base.attachComponent(renderer.clone());
      obj.detachComponent(renderer);
    }
    obj.add(base);
    ids.forEach((id, k) => {
      const level = buildNode(id, depth + 1);
      level.name = `LOD${k + 1}${json.nodes[id].name ? ` ${json.nodes[id].name}` : ''}`;
      level.transform.position = [0, 0, 0];
      level.transform.rotation = [0, 0, 0, 1];
      level.transform.scale = [1, 1, 1];
      obj.add(level);
    });
    const coverage: unknown = n.extras?.MSFT_screencoverage;
    const count = ids.length + 1;
    const group = new LODGroup();
    if (Array.isArray(coverage) && coverage.length >= count && coverage.every((v) => typeof v === 'number' && v >= 0)) {
      group.levels = (coverage as number[]).slice(0, count);
      group.cull = true;
    } else {
      group.levels = Array.from({ length: count }, (_, i) => 0.25 / 2 ** i);
    }
    obj.attachComponent(group);
  };
  // Nodes that are other nodes' levels of detail are built there, not as roots.
  const lodNodes = new Set<number>((json.nodes ?? []).flatMap((n: Json) => (Array.isArray(n.extensions?.MSFT_lod?.ids) ? n.extensions.MSFT_lod.ids : [])));

  const sceneIndex = json.scene ?? 0;
  const roots: number[] = (
    json.scenes?.[sceneIndex]?.nodes ??
    // No scenes: use every node that is not someone's child.
    (json.nodes ?? [])
      .map((_: Json, i: number) => i)
      .filter((i: number) => !(json.nodes as Json[]).some((n) => (n.children ?? []).includes(i)))
  ).filter((i: number) => !lodNodes.has(i));
  const animationDefs: Json[] = json.animations ?? [];
  // A single root node is returned directly instead of wrapping it, unless an animation moves it: then the wrapper
  // keeps where the model is placed apart from where the animation puts it.
  const animatesRoot = animationDefs.some((a) => (a.channels ?? []).some((c: Json) => roots.length === 1 && c.target?.node === roots[0]));
  let root: GameObject;
  if (roots.length === 1 && !animatesRoot) {
    root = buildNode(roots[0], 0);
  } else {
    root = new GameObject(name);
    for (const i of roots) root.add(buildNode(i, 0));
  }
  // Joints and animated objects are found by name paths, so names must tell siblings apart.
  if (skinned.length || animationDefs.length) uniqueSiblingNames(root);

  // --- Skins ----------------------------------------------------------------
  for (const { obj, prim, skin } of skinned) {
    const def = json.skins[skin];
    const jointNodes: number[] = def.joints ?? [];
    const joints = jointNodes.map((j) => {
      const target = nodeObjects.get(j);
      return (target && relativePath(obj, target)) ?? `\0missing joint ${j}`;
    });
    const ibm = def.inverseBindMatrices !== undefined ? (readAccessor(def.inverseBindMatrices) as Float32Array<ArrayBuffer>) : null;
    prim.mesh.skin = new Skin(joints, ibm, prim.joints!, prim.weights!, prim.mesh.vertices, VERTEX_STRIDE_FLOATS);
  }

  // --- Animations -----------------------------------------------------------
  const clips: AnimationClip[] = [];
  animationDefs.forEach((a, ai) => {
    const channels: AnimationChannel[] = [];
    for (const ch of a.channels ?? []) {
      const weights = ch.target?.path === 'weights';
      const property = weights ? 'morphWeights' : ANIMATED[ch.target?.path];
      const target = nodeObjects.get(ch.target?.node);
      const sampler = a.samplers?.[ch.sampler];
      if (!property || !target || !sampler) continue;
      const interpolation = sampler.interpolation === 'STEP' ? 'step' : sampler.interpolation === 'CUBICSPLINE' ? 'cubic' : 'linear';
      const times = readAccessor(sampler.input) as Float32Array, values = readAccessor(sampler.output) as Float32Array;
      // Morph weights belong to the node's mesh: with several primitives, to each child that draws one.
      const objects = weights && !target.mesh ? target.children.filter((c) => c.mesh?.morph) : [target];
      for (const o of objects) {
        const path = relativePath(root, o);
        if (path !== null) channels.push({ path, property, interpolation, times, values });
      }
    }
    let clipName = a.name || `Animation ${ai}`;
    for (let k = 2; clips.some((c) => c.name === clipName); k++) clipName = `${a.name || `Animation ${ai}`} ${k}`;
    clips.push(new AnimationClip(clipName, channels));
  });
  if (clips.length) root.attachComponent(new Animator({ clips, clip: clips[0].name }));
  return root;
}

/** Renames objects that share a name with an earlier sibling ("Bone", "Bone 2"…), so name paths find each one. */
function uniqueSiblingNames(root: GameObject): void {
  root.traverse((o) => {
    const seen = new Set<string>();
    for (const c of o.children) {
      let n = c.name;
      for (let k = 2; seen.has(n); k++) n = `${c.name} ${k}`;
      c.name = n;
      seen.add(n);
    }
  });
}
