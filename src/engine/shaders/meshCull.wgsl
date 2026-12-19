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
  // x = where the shadow views' blocks start in `out`, y = one block's size, z = LOD_SCREEN_SIZE (as bits)
  regions: vec4u,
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
  if (e.mainBatch != NONE && !outside(0u, c, ext)) {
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
    append(mainBatches + shadowBatch, mainBatches + (v - 1u) * shadowBatches + shadowBatch, block, e.slot);
  }
}
