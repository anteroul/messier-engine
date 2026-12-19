// The depth pyramid occlusion culling tests against (meshCulling.ts): mip 0 is the main pass's depth so far, each
// level after it a quarter of the one before, every texel the farthest depth under it. Reversed Z (1 near, 0 far): the
// farthest is the smallest. A box whose nearest point is farther than that, everywhere it covers, is hidden.

// Mip 0 from the depth buffer: the farthest of a pixel's samples (with MSAA), so an edge pixel never hides more than it covers.
@group(0) @binding(0) var depthMs: texture_depth_multisampled_2d;
@group(0) @binding(0) var depth1: texture_depth_2d;
@group(0) @binding(1) var level0: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8)
fn fromDepthMs(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(depthMs);
  if (id.x >= size.x || id.y >= size.y) {
    return;
  }
  var d = 1.0;
  for (var s = 0u; s < textureNumSamples(depthMs); s++) {
    d = min(d, textureLoad(depthMs, vec2u(id.xy), s));
  }
  textureStore(level0, vec2u(id.xy), vec4f(d, 0.0, 0.0, 0.0));
}

@compute @workgroup_size(8, 8)
fn fromDepth(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(depth1);
  if (id.x >= size.x || id.y >= size.y) {
    return;
  }
  textureStore(level0, vec2u(id.xy), vec4f(textureLoad(depth1, vec2u(id.xy), 0), 0.0, 0.0, 0.0));
}

// Each next level: the farthest of the texels it covers in the one before (three across when that one is odd-sized,
// so its last row and column aren't lost).
@group(0) @binding(2) var previous: texture_2d<f32>;
@group(0) @binding(3) var next: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8)
fn reduce(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(next);
  if (id.x >= size.x || id.y >= size.y) {
    return;
  }
  let prev = textureDimensions(previous);
  let base = id.xy * 2u;
  // The last texel of a level whose predecessor has an odd size takes in its extra row or column too.
  var extentX = 2u;
  var extentY = 2u;
  if (id.x == size.x - 1u && prev.x % 2u == 1u) {
    extentX = 3u;
  }
  if (id.y == size.y - 1u && prev.y % 2u == 1u) {
    extentY = 3u;
  }
  var d = 1.0;
  for (var y = 0u; y < extentY; y++) {
    for (var x = 0u; x < extentX; x++) {
      let p = min(base + vec2u(x, y), prev - 1u);
      d = min(d, textureLoad(previous, p, 0).r);
    }
  }
  textureStore(next, vec2u(id.xy), vec4f(d, 0.0, 0.0, 0.0));
}
