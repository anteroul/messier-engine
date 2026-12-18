// Shared by the mesh shaders (prepended to mesh.wgsl and shadow.wgsl): the per-material uniforms, the per-instance
// object data and morphing. Layouts must match Renderer.prepareMaterial() (Material, 64 B), DrawList's packing (Object,
// 208 B) and MorphBuffers (morph.ts). Both shaders declare the storage arrays `morphDeltas` and `morphWeights`.

struct Material {
  baseColor: vec4f,
  // rgb = emissive (linear, pre-multiplied by strength), w = metallic
  emissive: vec4f,
  // x = roughness, y = unlit flag, z = alpha cutoff, w = has normal map
  params: vec4f,
  // x = normal scale, y = occlusion strength, z = blended (alpha out is the opacity; otherwise 1), w = additive (fog
  // fades it instead of covering it)
  maps: vec4f,
};

struct Object {
  model: mat4x4f,
  normal: mat4x4f,
  // The model matrix of the previous frame: motion vectors for temporal antialiasing.
  prevModel: mat4x4f,
  // Skinned meshes: where the instance's joint matrices start in the joint array, now (x) and in the previous frame
  // (y, for motion vectors). Morphing instances: where their mesh's deltas start in morphDeltas (z), and their weight
  // record in morphWeights (w; 0 = no morphing).
  skin: vec4u,
};

// Foliage wind (foliage.ts): a foliage instance's skin.x holds its wind (world x and z sway per meter of height, two
// halves) and skin.y its speed (cycles per second, f32 bits); 0 for everything else. Only the stages of meshes without
// a skin call this: theirs is the only skin.x that isn't a joint offset. The sway grows with the vertex's height above
// the mesh's origin (so the base stays put), leans mostly downwind, and its phase varies with the instance's place.
fn windOffset(object: Object, local: vec3f, time: f32) -> vec3f {
  if (object.skin.x == 0u) {
    return vec3f(0.0);
  }
  let wind = unpack2x16float(object.skin.x);
  let t = time * bitcast<f32>(object.skin.y) * 6.2831853;
  let phase = dot(object.model[3].xz, vec2f(0.37, 0.53));
  let sway = 0.35 + 0.65 * (sin(t + phase) * 0.7 + sin(t * 2.3 + phase * 1.7) * 0.3);
  let height = max(local.y, 0.0) * length(object.model[1].xyz);
  return vec3f(wind.x, 0.0, wind.y) * height * sway;
}

// Skinned vertices: up to four joints by weight (skin.ts). The skin matrix is a weighted sum of joint matrices,
// each a joint's world matrix times its inverse bind matrix in the object's space.
struct SkinIn {
  joints: vec4u,
  weights: vec4f,
};

struct Morphed {
  position: vec3f,
  // The position with the previous frame's weights (motion vectors).
  previous: vec3f,
  normal: vec3f,
};

// Blends the instance's morph targets into a vertex, in the mesh's space (before skinning). A weight record is the
// target count, then the weights now, then the previous frame's; the deltas are per vertex, per target, the position
// offset and the normal offset.
fn morph(object: Object, vertex: u32, position: vec3f, normal: vec3f) -> Morphed {
  var out = Morphed(position, position, normal);
  let w = object.skin.w;
  if (w == 0u) {
    return out;
  }
  let count = u32(morphWeights[w]);
  let base = object.skin.z + vertex * count * 2u;
  for (var t = 0u; t < count; t++) {
    let now = morphWeights[w + 1u + t];
    let before = morphWeights[w + 1u + count + t];
    let dp = morphDeltas[base + t * 2u].xyz;
    out.position += dp * now;
    out.previous += dp * before;
    out.normal += morphDeltas[base + t * 2u + 1u].xyz * now;
  }
  return out;
}
