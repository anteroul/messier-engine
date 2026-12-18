// The `foliage` pass: culls one Foliage's instances (foliage.ts; cullFoliage() is the CPU reference) for up to 17
// views (the camera, then, when it casts shadows, the cascades and the point/spot shadow layers) and writes each view's
// survivors as Objects, the mesh pipelines' instance data, into that view's region, counting them in its indirect draw
// arguments. The camera's and the cascades' regions hold `counts.z` slots each, the point/spot layers' (which only reach
// as far as their light) `counts.w`, starting at `locals.y`. Copies farther from the camera than `fade.z` are the LOD
// level's: a region fills with the near ones from its start and the far ones from its end, each with its own arguments. Standalone:
// `Object` mirrors meshData.wgsl's.

struct Object {
  model: mat4x4f,
  normal: mat4x4f,
  prevModel: mat4x4f,
  skin: vec4u,
};

struct Params {
  // Six planes per view (frustumPlanes(), not normalized).
  planes: array<vec4f, 102>,
  // xyz = the camera, whose distance the fade goes by in every view.
  eye: vec4f,
  // x = fade start, y = fade end, z = the LOD distance (huge without a LOD level).
  fade: vec4f,
  // The mesh's bounding sphere in its own space: xyz = center, w = radius.
  bounds: vec4f,
  // x = instances, y = views, z = slots of the camera's and each cascade's region, w = of each point/spot layer's.
  counts: vec4u,
  // xy = wind sway per meter of height along world x and z, z = its speed (cycles per second); see windOffset().
  wind: vec4f,
  // x = the first point/spot layer's view, y = where their regions start (in slots).
  locals: vec4u,
};

// View v's first slot, and how many it holds.
fn region(v: u32) -> vec2u {
  if (v < params.locals.x) {
    return vec2u(v * params.counts.z, params.counts.z);
  }
  return vec2u(params.locals.y + (v - params.locals.x) * params.counts.w, params.counts.w);
}

@group(0) @binding(0) var<uniform> params: Params;
// Two vec4s per instance: world position and scale, then the rotation quaternion.
@group(0) @binding(1) var<storage, read> instances: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> objects: array<Object>;
// Per view, two drawIndexedIndirect arguments of five (index count, instance count, first index, base vertex, first
// instance): the near level's, then the far level's. After all the views' (at 10 × MAX_VIEWS), a count per view of the
// slots taken, which keeps near + far within the region.
@group(0) @binding(3) var<storage, read_write> args: array<atomic<u32>>;
const MAX_VIEWS = 17u;

// foliage.ts's hash2() and fadeThreshold().
fn hash2(a: u32, b: u32) -> u32 {
  var h = ((a ^ 0x9e3779b9u) * 0x85ebca6bu) ^ ((b + 0x632be5abu) * 0xc2b2ae35u);
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  return h ^ (h >> 16u);
}

fn rotate(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= params.counts.x) {
    return;
  }
  let p = instances[i * 2u];
  let q = instances[i * 2u + 1u];
  let s = p.w;
  let center = p.xyz + rotate(q, params.bounds.xyz * s);
  let radius = params.bounds.w * s;
  let start = params.fade.x;
  let end = params.fade.y;
  let d = distance(center, params.eye.xyz);
  let fade = select(select(0.0, 1.0, d >= end), clamp((d - start) / (end - start), 0.0, 1.0), end > start);
  if (fade > f32(hash2(i, 0x5bd1e995u)) / 4294967296.0) {
    return;
  }

  // The instance's matrices: T · R · S, and for normals R / S (the inverse transpose of a uniform scale and rotation).
  let x = rotate(q, vec3f(1.0, 0.0, 0.0));
  let y = rotate(q, vec3f(0.0, 1.0, 0.0));
  let z = rotate(q, vec3f(0.0, 0.0, 1.0));
  var o: Object;
  o.model = mat4x4f(vec4f(x * s, 0.0), vec4f(y * s, 0.0), vec4f(z * s, 0.0), vec4f(p.xyz, 1.0));
  o.normal = mat4x4f(vec4f(x / s, 0.0), vec4f(y / s, 0.0), vec4f(z / s, 0.0), vec4f(0.0, 0.0, 0.0, 1.0));
  o.prevModel = o.model;
  // Foliage's skin.x and skin.y carry its wind (no foliage mesh has a skin); zw stay 0: no morphing.
  o.skin = select(vec4u(0u), vec4u(pack2x16float(params.wind.xy), bitcast<u32>(params.wind.z), 0u, 0u), any(params.wind.xy != vec2f(0.0)));

  for (var v = 0u; v < params.counts.y; v++) {
    var inside = true;
    for (var k = 0u; k < 6u; k++) {
      let plane = params.planes[v * 6u + k];
      if (dot(plane.xyz, center) + plane.w < -radius * length(plane.xyz)) {
        inside = false;
      }
    }
    if (!inside) {
      continue;
    }
    let r = region(v);
    // A slot in the region first, then a place in this level's list: near from the start, far from the end.
    if (atomicAdd(&args[MAX_VIEWS * 10u + v], 1u) >= r.y) {
      continue;
    }
    if (d > params.fade.z) {
      let slot = atomicAdd(&args[v * 10u + 6u], 1u);
      objects[r.x + r.y - 1u - slot] = o;
    } else {
      let slot = atomicAdd(&args[v * 10u + 1u], 1u);
      objects[r.x + slot] = o;
    }
  }
}
