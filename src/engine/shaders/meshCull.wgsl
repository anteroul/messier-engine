// GPU culling of the scene's opaque mesh renderers (meshCulling.ts): one thread per renderer tests its world box against
// the camera and every shadow view, picks its level of detail, and appends its slot to the right batch's region,
// counting it in that batch's drawIndexedIndirect arguments. Mirrors DrawList's CPU path (batching.ts) and lod.ts's
// lodLevel(): the render test compares what both draw.

const MAX_VIEWS = 17u;
const NONE = 0xffffffffu;

struct Params {
  // Six planes per view: the camera, then the shadow views (cascades, then point/spot layers).
  planes: array<vec4f, 102>,
  // xyz = eye, w = lodScale (cot(fov / 2); 0: every renderer at level 0)
  eye: vec4f,
  // x = entries, y = views, z = main batches, w = shadow batches
  counts: vec4u,
  // x = where the shadow views' blocks start in `out`, y = one block's size, z = LOD_SCREEN_SIZE (as bits), w = the main
  // batches' regions together (the late phase's regions follow them)
  regions: vec4u,
  // Occlusion culling: the camera's (unjittered) view-projection, and x = on, y = the depth pyramid's mips, z = the
  // counter of renderers it hid (an index into `args`)
  viewProj: mat4x4f,
  occlusion: vec4u,
};

struct Entry {
  slot: u32,
  mainBatch: u32,
  mainLevels: u32,
  shadowBatch: u32,
  shadowLevels: u32,
  lod: u32,
  pad0: u32,
  pad1: u32,
};

@group(0) @binding(0) var<uniform> params: Params;
// Per slot: its world box as center xyz and half extents xyz (DrawList's slotBounds).
@group(0) @binding(1) var<storage, read> bounds: array<f32>;
@group(0) @binding(2) var<storage, read> entries: array<Entry>;
// Per batch, main ones first: x = its region's start (main: in `out`; shadow: in each view's block).
@group(0) @binding(3) var<storage, read> batches: array<vec4u>;
// Five u32 per drawIndexedIndirect: the main batches', then each shadow view's shadow batches'.
@group(0) @binding(4) var<storage, read_write> args: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> out: array<u32>;
// Per slot, the level of detail drawn last (hysteresis).
@group(0) @binding(6) var<storage, read_write> levels: array<u32>;
// The depth pyramid (hiz.wgsl), and per slot whether it was seen last frame (drawn early) or not (tested late).
@group(0) @binding(7) var hiz: texture_2d<f32>;
@group(0) @binding(8) var<storage, read_write> seen: array<u32>;

fn outside(view: u32, c: vec3f, e: vec3f) -> bool {
  for (var p = 0u; p < 6u; p++) {
    let pl = params.planes[view * 6u + p];
    if (dot(pl.xyz, c) + pl.w + dot(e, abs(pl.xyz)) < 0.0) {
      return true;
    }
  }
  return false;
}

// lod.ts's lodLevel(): one level per halving of the screen size past LOD_SCREEN_SIZE, a tenth of slack each way.
fn lodLevel(size: f32, count: u32, current: u32) -> u32 {
  let cur = min(current, count);
  if (count == 0u || !(size > 0.0)) {
    return cur;
  }
  let x = max(0.0, log2(bitcast<f32>(params.regions.z) / size) + 1.0);
  let wanted = min(count, u32(floor(x)));
  if (wanted > cur && x < f32(cur) + 1.1) {
    return cur;
  }
  if (wanted < cur && x > f32(cur) - 0.1) {
    return cur;
  }
  return wanted;
}

fn append(batch: u32, argIndex: u32, regionStart: u32, slot: u32) {
  let i = atomicAdd(&args[argIndex * 5u + 1u], 1u);
  out[regionStart + batches[batch].x + i] = slot;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let index = id.x;
  if (index >= params.counts.x) {
    return;
  }
  let e = entries[index];
  let b = e.slot * 6u;
  let c = vec3f(bounds[b], bounds[b + 1u], bounds[b + 2u]);
  let ext = vec3f(bounds[b + 3u], bounds[b + 4u], bounds[b + 5u]);

  var level = 0u;
  if (e.lod != 0u && e.mainLevels > 0u && params.eye.w > 0.0) {
    let radius = length(ext);
    let distance = max(1e-6, length(c - params.eye.xyz));
    level = lodLevel(radius / distance * params.eye.w, e.mainLevels, levels[e.slot]);
    levels[e.slot] = level;
  }

  // A renderer of a small group is drawn from the CPU for the camera (its mainBatch is NONE), maybe not for shadows.
  // With occlusion culling, only what was seen last frame is drawn now; the rest waits for the late phase.
  if (e.mainBatch != NONE && !outside(0u, c, ext) && (params.occlusion.x == 0u || seen[e.slot] != 0u)) {
    let batch = e.mainBatch + level;
    append(batch, batch, 0u, e.slot);
  }
  if (e.shadowBatch == NONE) {
    return;
  }
  // Shadow casters draw one level coarser than the camera sees them.
  var shadowLevel = 0u;
  if (e.lod != 0u) {
    shadowLevel = min(level + 1u, e.shadowLevels);
  }
  let shadowBatch = e.shadowBatch + shadowLevel;
  let mainBatches = params.counts.z;
  let shadowBatches = params.counts.w;
  for (var v = 1u; v < params.counts.y; v++) {
    if (outside(v, c, ext)) {
      continue;
    }
    let block = params.regions.x + (v - 1u) * params.regions.y;
    // The batch table is the main batches then the shadow ones; the arguments have the late main batches between.
    append(mainBatches + shadowBatch, 2u * mainBatches + (v - 1u) * shadowBatches + shadowBatch, block, e.slot);
  }
}

// Whether the depth pyramid hides the box: its nearest point (the largest reversed-Z depth of its corners) is farther
// than the farthest depth over the screen rectangle it covers (with a pixel of margin), read at the level where that
// rectangle spans at most two texels each way. A box reaching behind the camera is never hidden.
fn hidden(c: vec3f, e: vec3f) -> bool {
  var lo = vec2f(1e9);
  var hi = vec2f(-1e9);
  var nearest = 0.0;
  for (var i = 0u; i < 8u; i++) {
    let corner = c + e * vec3f(select(-1.0, 1.0, (i & 1u) != 0u), select(-1.0, 1.0, (i & 2u) != 0u), select(-1.0, 1.0, (i & 4u) != 0u));
    let clip = params.viewProj * vec4f(corner, 1.0);
    if (clip.w <= 1e-5) {
      return false;
    }
    let ndc = clip.xyz / clip.w;
    lo = min(lo, ndc.xy);
    hi = max(hi, ndc.xy);
    nearest = max(nearest, ndc.z);
  }
  let size = vec2f(textureDimensions(hiz, 0));
  let pLo = clamp(vec2f(lo.x * 0.5 + 0.5, 0.5 - hi.y * 0.5) * size - 1.0, vec2f(0.0), size - 1.0);
  let pHi = clamp(vec2f(hi.x * 0.5 + 0.5, 0.5 - lo.y * 0.5) * size + 1.0, vec2f(0.0), size - 1.0);
  let mips = params.occlusion.y;
  var level = min(u32(ceil(log2(max(max(pHi.x - pLo.x, pHi.y - pLo.y), 1.0)))), mips - 1u);
  var tLo = vec2u(0u);
  var tHi = vec2u(0u);
  loop {
    let scale = f32(1u << level);
    tLo = vec2u(floor(pLo / scale));
    tHi = min(vec2u(floor(pHi / scale)), textureDimensions(hiz, level) - 1u);
    if ((tHi.x - tLo.x <= 1u && tHi.y - tLo.y <= 1u) || level + 1u >= mips) {
      break;
    }
    level++;
  }
  let far = min(
    min(textureLoad(hiz, tLo, level).r, textureLoad(hiz, vec2u(tHi.x, tLo.y), level).r),
    min(textureLoad(hiz, vec2u(tLo.x, tHi.y), level).r, textureLoad(hiz, tHi, level).r),
  );
  return nearest < far;
}

// The late phase, after the depth pyramid was built from what the early phase drew: every renderer in view that wasn't
// drawn early and isn't hidden is drawn now (into the late batches), and every renderer's `seen` is what this test said.
@compute @workgroup_size(64)
fn late(@builtin(global_invocation_id) id: vec3u) {
  let index = id.x;
  if (index >= params.counts.x) {
    return;
  }
  let e = entries[index];
  if (e.mainBatch == NONE) {
    return;
  }
  let b = e.slot * 6u;
  let c = vec3f(bounds[b], bounds[b + 1u], bounds[b + 2u]);
  let ext = vec3f(bounds[b + 3u], bounds[b + 4u], bounds[b + 5u]);
  if (outside(0u, c, ext)) {
    seen[e.slot] = 0u;
    return;
  }
  let occluded = hidden(c, ext);
  if (occluded) {
    atomicAdd(&args[params.occlusion.z], 1u);
  } else if (seen[e.slot] == 0u) {
    var level = 0u;
    if (e.lod != 0u && e.mainLevels > 0u && params.eye.w > 0.0) {
      level = min(levels[e.slot], e.mainLevels);
    }
    let batch = e.mainBatch + level;
    append(batch, params.counts.z + batch, params.regions.w, e.slot);
  }
  seen[e.slot] = select(1u, 0u, occluded);
}
