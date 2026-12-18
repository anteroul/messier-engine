// The `light clustering` pass: one invocation per cluster lists the point and spot lights whose range reaches into
// the cluster's view-space box (clusters.ts has the grid, the lists' layout and the CPU reference of this test).
// Lights are read in chunks of 64 into workgroup memory, transformed to view space once per chunk. Standalone (the CLUSTER_* constants
// are prepended from clusters.ts); `Light` mirrors common.wgsl's.

struct Light {
  position: vec4f,
  direction: vec4f,
  color: vec4f,
  params: vec4f,
};

struct Params {
  view: mat4x4f,
  // The frame's lights; the ones before firstLocal are directional and stay out of the grid.
  lightCount: u32,
  firstLocal: u32,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> lights: array<Light>;
// Per cluster, its box: min (xyz), then max (xyz).
@group(0) @binding(2) var<storage, read> bounds: array<vec4f>;
// An offset and a count per cluster (CLUSTER_HEADER entries), then the shared list of light indices.
@group(0) @binding(3) var<storage, read_write> clusterLights: array<u32>;
// How much of the shared list is taken; zeroed before the pass.
@group(0) @binding(4) var<storage, read_write> used: atomic<u32>;

const CHUNK = 64u;
// View-space center and range of the chunk's lights (range 0: no light).
var<workgroup> spheres: array<vec4f, 64>;

// Loads the chunk of lights starting at `base` into `spheres`. Every invocation of the workgroup calls it.
fn loadChunk(base: u32, local: u32) {
  let i = base + local;
  var s = vec4f(0.0);
  if (i < params.lightCount) {
    let light = lights[i];
    s = vec4f((params.view * vec4f(light.position.xyz, 1.0)).xyz, light.direction.w);
  }
  spheres[local] = s;
}

fn reaches(sphere: vec4f, lo: vec3f, hi: vec3f) -> bool {
  let d = clamp(sphere.xyz, lo, hi) - sphere.xyz;
  return sphere.w > 0.0 && dot(d, d) <= sphere.w * sphere.w;
}

// Two rounds over the lights: count the cluster's lights, take that much room in the shared list, then write them.
// The loops' bounds come from the uniform, so every invocation reaches the barriers.
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) local: u32) {
  let cluster = id.x;
  let valid = cluster < CLUSTER_COUNT;
  var lo = vec3f(0.0);
  var hi = vec3f(0.0);
  if (valid) {
    lo = bounds[cluster * 2u].xyz;
    hi = bounds[cluster * 2u + 1u].xyz;
  }
  var count = 0u;
  for (var base = params.firstLocal; base < params.lightCount; base += CHUNK) {
    loadChunk(base, local);
    workgroupBarrier();
    let n = min(CHUNK, params.lightCount - base);
    for (var k = 0u; k < n; k++) {
      count += select(0u, 1u, valid && reaches(spheres[k], lo, hi));
    }
    workgroupBarrier();
  }
  var offset = 0u;
  if (valid && count > 0u) {
    offset = atomicAdd(&used, count);
  }
  // What fits of the shared list.
  let room = select(0u, min(count, CLUSTER_ENTRIES - offset), offset < CLUSTER_ENTRIES);
  var written = 0u;
  // Every invocation goes through the loop (the barriers), writing only while it has room.
  for (var base = params.firstLocal; base < params.lightCount; base += CHUNK) {
    loadChunk(base, local);
    workgroupBarrier();
    let n = min(CHUNK, params.lightCount - base);
    for (var k = 0u; k < n; k++) {
      if (written < room && reaches(spheres[k], lo, hi)) {
        clusterLights[CLUSTER_HEADER + offset + written] = base + k;
        written++;
      }
    }
    workgroupBarrier();
  }
  if (valid) {
    clusterLights[cluster * 2u] = offset;
    clusterLights[cluster * 2u + 1u] = room;
  }
}
