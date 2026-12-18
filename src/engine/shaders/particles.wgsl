// Particles (particleRenderer.ts), common.wgsl prepended. A quad per slot of a system's buffer, six vertices each,
// collapsed for empty slots: facing the camera and turning with the particle's spin, or stretched along its motion.
// Unlit linear radiance, straight color with the opacity in alpha, blended like transparent meshes (pipelines.ts).

struct Particle {
  pos: vec3f,
  age: f32,
  vel: vec3f,
  life: f32,
  color: vec4f,
  size: f32,
  rot: f32,
  spin: f32,
  seed: f32,
};

// Layout must match ParticleRenderer.prepare().
struct Draw {
  // Particles to world: the emitter's world matrix (local space) or the identity (world space).
  model: mat4x4f,
  // xyz = the view's right (world), w = stretch (seconds of travel)
  right: vec4f,
  // xyz = the view's up (world), w = 1 with a texture
  up: vec4f,
  endColor: vec4f,
  // x = size at the end of a life, times the start size; y = intensity, z = additive (fog fades it instead of covering it)
  params: vec4f,
};

@group(1) @binding(0) var<storage, read> particles: array<Particle>;
@group(1) @binding(1) var<uniform> draw: Draw;
@group(1) @binding(2) var sprite: texture_2d<f32>;
@group(1) @binding(3) var spriteSampler: sampler;

struct VsOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec4f,
  @location(2) worldPos: vec3f,
};

const CORNERS = array<vec2f, 6>(
  vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  vec2f(-1.0, -1.0), vec2f(1.0, 1.0), vec2f(-1.0, 1.0),
);

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
  var out: VsOut;
  let p = particles[ii];
  if (p.age < 0.0 || p.age >= p.life) {
    // An empty slot: behind the near plane, so it's clipped.
    out.position = vec4f(0.0, 0.0, -1.0, 1.0);
    return out;
  }
  let t = clamp(p.age / p.life, 0.0, 1.0);
  let corner = CORNERS[vi];
  let center = (draw.model * vec4f(p.pos, 1.0)).xyz;
  let half = 0.5 * p.size * mix(1.0, draw.params.x, t);
  let vel = (draw.model * vec4f(p.vel, 0.0)).xyz;
  let speed = length(vel);
  var offset: vec3f;
  if (draw.right.w > 0.0 && speed > 1e-4) {
    // Stretched along its motion, trailing behind, and turned toward the camera as far as that allows.
    let along = vel / speed;
    let side = cross(along, frame.cameraPos.xyz - center);
    let sideLength = length(side);
    let across = select(draw.right.xyz, side / sideLength, sideLength > 1e-6);
    let trail = speed * draw.right.w;
    offset = across * corner.x * half + along * (corner.y * (half + trail * 0.5) - trail * 0.5);
  } else {
    let angle = p.rot + p.spin * p.age;
    let c = cos(angle);
    let s = sin(angle);
    let q = vec2f(corner.x * c - corner.y * s, corner.x * s + corner.y * c) * half;
    offset = draw.right.xyz * q.x + draw.up.xyz * q.y;
  }
  out.position = frame.viewProj * vec4f(center + offset, 1.0);
  out.worldPos = center + offset;
  out.uv = vec2f(corner.x * 0.5 + 0.5, 0.5 - corner.y * 0.5);
  out.color = mix(p.color, draw.endColor, t);
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4f {
  // Sampled before branching: textureSample must stay in uniform control flow.
  let tex = textureSample(sprite, spriteSampler, in.uv);
  var c = in.color;
  if (draw.up.w > 0.5) {
    c = c * tex;
  } else {
    // A soft round dot.
    let k = clamp(1.0 - length(in.uv * 2.0 - 1.0), 0.0, 1.0);
    c.a = c.a * k * k * (3.0 - 2.0 * k);
  }
  return applyFog(vec4f(max(c.rgb, vec3f(0.0)) * draw.params.y, clamp(c.a, 0.0, 1.0)), in.worldPos, draw.params.z > 0.5);
}
