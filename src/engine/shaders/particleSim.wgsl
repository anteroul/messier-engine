// Particle simulation (particleRenderer.ts). Standalone. One invocation per slot of a system's ring buffer: the slots
// from `counts.x`, `counts.y` of them (wrapping), start new particles this step; the others age, move and die. A step
// is dispatched once per uniform slot (dynamic offset), in order.

struct Particle {
  pos: vec3f,
  // Seconds alive; < 0: the slot is empty.
  age: f32,
  vel: vec3f,
  life: f32,
  color: vec4f,
  size: f32,
  // Radians, and radians per second.
  rot: f32,
  spin: f32,
  seed: f32,
};

// Layout must match ParticleRenderer.writeStep().
struct Sim {
  // Where particles start: the emitter's world matrix (world space) or the identity (local space).
  emitter: mat4x4f,
  // xyz = where the emitter was when the step began (local space: its origin, 0), w = 1 to empty every slot first
  prevPos: vec4f,
  // xyz = acceleration in the simulation's space, w = drag per second
  gravity: vec4f,
  // x = turbulence strength, y = its frequency (1 / scale), z = the system's time, w = this step's seconds
  noise: vec4f,
  // x = first spawn slot, y = how many spawn, z = slots, w = this step's random seed
  counts: vec4u,
  // x = shape (PARTICLE_SHAPE_INDEX), y = radius, z = cone angle (radians), w = how many of the spawns are a burst
  // (the first ones: where the emitter is now; the rest spread over the step and the emitter's path)
  shape: vec4f,
  // xyz = box half size
  box: vec4f,
  // xy = lifetime range, zw = speed range
  lifeSpeed: vec4f,
  // xy = size range, zw = rotation range (radians)
  sizeRot: vec4f,
  // xy = spin range (radians per second)
  spin: vec4f,
  color: vec4f,
  color2: vec4f,
};

@group(0) @binding(0) var<uniform> sim: Sim;
@group(0) @binding(1) var<storage, read_write> particles: array<Particle>;

const TAU = 6.28318530718;

fn pcg(v: u32) -> u32 {
  let state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn rand(state: ptr<function, u32>) -> f32 {
  *state = pcg(*state);
  return f32(*state >> 8u) / 16777216.0;
}

/** A direction uniform over the sphere. */
fn randomDirection(state: ptr<function, u32>) -> vec3f {
  let z = rand(state) * 2.0 - 1.0;
  let a = rand(state) * TAU;
  let r = sqrt(max(0.0, 1.0 - z * z));
  return vec3f(r * cos(a), z, r * sin(a));
}

fn safeNormalize(v: vec3f) -> vec3f {
  let l = length(v);
  return select(vec3f(0.0, 1.0, 0.0), v / l, l > 1e-8);
}

/** Smooth swirls, cheap: waves along the other two axes, drifting with time. */
fn turbulence(p: vec3f, t: f32) -> vec3f {
  return vec3f(
    sin(p.y * 1.31 + t * 0.9) + 0.5 * sin(p.z * 2.17 - t * 1.3),
    sin(p.z * 1.73 + t * 1.1) + 0.5 * sin(p.x * 2.31 + t * 0.7),
    sin(p.x * 1.57 - t * 1.2) + 0.5 * sin(p.y * 1.93 + t),
  );
}

fn integrate(p0: Particle, dt: f32) -> Particle {
  var p = p0;
  p.age = p.age + dt;
  if (p.age >= p.life) {
    p.age = -1.0;
    return p;
  }
  var a = sim.gravity.xyz;
  if (sim.noise.x != 0.0) {
    a = a + turbulence(p.pos * sim.noise.y + vec3f(p.seed * 37.0), sim.noise.z + p.seed * 11.0) * sim.noise.x;
  }
  p.vel = (p.vel + a * dt) * exp(-sim.gravity.w * dt);
  p.pos = p.pos + p.vel * dt;
  return p;
}

fn spawn(slot: u32, burst: bool) -> Particle {
  var s = pcg(slot * 9781u + pcg(sim.counts.w + 1u));
  let shape = u32(sim.shape.x);
  var pos = vec3f(0.0);
  var dir = vec3f(0.0, 1.0, 0.0);
  switch shape {
    case 0u: {
      dir = randomDirection(&s);
    }
    case 1u, 2u: {
      // Inside the (half) sphere, heading out from its middle.
      dir = randomDirection(&s);
      if (shape == 2u) {
        dir.y = abs(dir.y);
      }
      pos = dir * sim.shape.y * pow(rand(&s), 1.0 / 3.0);
    }
    case 3u: {
      // On a disc of the radius, heading up within the angle (uniform over the cone's cap).
      let a = rand(&s) * TAU;
      let r = sim.shape.y * sqrt(rand(&s));
      pos = vec3f(cos(a) * r, 0.0, sin(a) * r);
      let z = mix(cos(sim.shape.z), 1.0, rand(&s));
      let b = rand(&s) * TAU;
      let q = sqrt(max(0.0, 1.0 - z * z));
      dir = vec3f(q * cos(b), z, q * sin(b));
    }
    default: {
      pos = (vec3f(rand(&s), rand(&s), rand(&s)) * 2.0 - 1.0) * sim.box.xyz;
    }
  }
  var p: Particle;
  let start = (sim.emitter * vec4f(pos, 1.0)).xyz;
  // Spawned at a random moment of the step: `back` of it ago, where the emitter was then, and moved on since. A
  // burst happens at the end of the step.
  let back = select(rand(&s), 0.0, burst);
  p.pos = start + (sim.prevPos.xyz - sim.emitter[3].xyz) * back;
  p.vel = safeNormalize((sim.emitter * vec4f(dir, 0.0)).xyz) * mix(sim.lifeSpeed.z, sim.lifeSpeed.w, rand(&s));
  p.life = max(1e-3, mix(sim.lifeSpeed.x, sim.lifeSpeed.y, rand(&s)));
  p.color = mix(sim.color, sim.color2, rand(&s));
  p.size = mix(sim.sizeRot.x, sim.sizeRot.y, rand(&s));
  p.rot = mix(sim.sizeRot.z, sim.sizeRot.w, rand(&s));
  p.spin = mix(sim.spin.x, sim.spin.y, rand(&s));
  p.seed = rand(&s);
  p.age = 0.0;
  return integrate(p, back * sim.noise.w);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  let slots = sim.counts.z;
  if (slot >= slots) {
    return;
  }
  var p = particles[slot];
  if (sim.prevPos.w > 0.5) {
    p.age = -1.0;
  }
  let rel = (slot + slots - sim.counts.x) % slots;
  if (rel < sim.counts.y) {
    p = spawn(slot, f32(rel) < sim.shape.w);
  } else if (p.age >= 0.0) {
    p = integrate(p, sim.noise.w);
  }
  particles[slot] = p;
}
