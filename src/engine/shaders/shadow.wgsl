// Depth-only pass for one shadow view (a cascade, or a point/spot light layer). meshData.wgsl (Material, Object,
// SkinIn) is prepended.

struct ShadowFrame {
  lightViewProj: mat4x4f,
  // x = the frame's time, for foliage wind (windOffset() in meshData.wgsl).
  time: vec4f,
};

@group(0) @binding(0) var<uniform> shadow: ShadowFrame;
@group(1) @binding(0) var<storage, read> objects: array<Object>;
@group(1) @binding(1) var<storage, read> jointMatrices: array<mat4x4f>;
@group(1) @binding(2) var<storage, read> morphDeltas: array<vec4f>;
@group(1) @binding(3) var<storage, read> morphWeights: array<f32>;
// The slots this frame draws (DrawList.instances): an instance's Object is objects[instances[instance_index]].
@group(1) @binding(4) var<storage, read> instances: array<u32>;

// The vertex's position with the instance's morph targets blended in.
fn morphed(object: Object, vertex: u32, position: vec3f) -> vec4f {
  return vec4f(morph(object, vertex, position, vec3f(0.0)).position, 1.0);
}

fn skinMatrix(first: u32, skin: SkinIn) -> mat4x4f {
  let j = skin.joints + vec4u(first);
  let w = skin.weights;
  return jointMatrices[j.x] * w.x + jointMatrices[j.y] * w.y + jointMatrices[j.z] * w.z + jointMatrices[j.w] * w.w;
}

@vertex
fn vs_main(@location(0) position: vec3f, @builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> @builtin(position) vec4f {
  let object = objects[instances[instance]];
  return shadow.lightViewProj * (object.model * morphed(object, vertex, position) + vec4f(windOffset(object, position, shadow.time.x), 0.0));
}

// Skinned casters (the `skinned` variant): joint indices and weights from the second vertex buffer.
@vertex
fn vs_skinned(
  @location(0) position: vec3f,
  @location(2) joints: vec4u,
  @location(3) weights: vec4f,
  @builtin(vertex_index) vertex: u32,
  @builtin(instance_index) instance: u32,
) -> @builtin(position) vec4f {
  let object = objects[instances[instance]];
  return shadow.lightViewProj * object.model * skinMatrix(object.skin.x, SkinIn(joints, weights)) * morphed(object, vertex, position);
}

// Alpha-tested casters (materials with an alpha cutoff): UVs in, and a fragment stage that leaves the shadow map
// alone where the base color is transparent, as the main pass discards those pixels. The material is group 2 (the
// same bind group as the main pass's group 1; the shadow pass's group 0 isn't the frame group).

@group(2) @binding(0) var<uniform> material: Material;
@group(2) @binding(1) var baseColorTex: texture_2d<f32>;
@group(2) @binding(2) var baseSampler: sampler;

struct AlphaOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_alpha(@location(0) position: vec3f, @location(1) uv: vec2f, @builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> AlphaOut {
  var out: AlphaOut;
  let object = objects[instances[instance]];
  out.clip = shadow.lightViewProj * (object.model * morphed(object, vertex, position) + vec4f(windOffset(object, position, shadow.time.x), 0.0));
  out.uv = uv;
  return out;
}

@vertex
fn vs_alpha_skinned(
  @location(0) position: vec3f,
  @location(1) uv: vec2f,
  @location(2) joints: vec4u,
  @location(3) weights: vec4f,
  @builtin(vertex_index) vertex: u32,
  @builtin(instance_index) instance: u32,
) -> AlphaOut {
  var out: AlphaOut;
  let object = objects[instances[instance]];
  out.clip = shadow.lightViewProj * object.model * skinMatrix(object.skin.x, SkinIn(joints, weights)) * morphed(object, vertex, position);
  out.uv = uv;
  return out;
}

@fragment
fn fs_alpha(in: AlphaOut) {
  // Sampled before the branch: textureSample needs uniform control flow.
  let alpha = textureSample(baseColorTex, baseSampler, in.uv).a * material.baseColor.a;
  if (alpha < material.params.z) {
    discard;
  }
}
