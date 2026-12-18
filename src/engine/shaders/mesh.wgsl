// Forward PBR shader (metallic-roughness, GGX) with N dynamic lights and PCF-filtered shadow maps: cascades for one
// directional light, and point and spot light shadows. Material textures follow glTF: base color and emissive are
// sRGB; normal, metallic-roughness (G, B) and occlusion (R) are linear. Meshes carry no tangents, so normal maps use
// a tangent frame built per pixel from screen-space derivatives of position and UV.

@group(0) @binding(1) var<storage, read> lights: array<Light>;
@group(0) @binding(2) var shadowMap: texture_depth_2d_array;
@group(0) @binding(3) var shadowSampler: sampler_comparison;
// Point and spot light shadows: a layer per spot light, six per point light, each with its matrix (shadows.ts).
@group(0) @binding(6) var localShadowMap: texture_depth_2d_array;
@group(0) @binding(7) var<storage, read> localShadowViews: array<mat4x4f>;
// Image-based lighting from a gradient or image sky (environment.ts): diffuse irradiance, the specular environment
// prefiltered by roughness (a mip per step of SPECULAR_LEVELS), and the split-sum BRDF table.
@group(0) @binding(8) var irradianceMap: texture_cube<f32>;
@group(0) @binding(9) var specularMap: texture_cube<f32>;
@group(0) @binding(10) var brdfLut: texture_2d<f32>;
@group(0) @binding(11) var envSampler: sampler;
const SPECULAR_LEVELS = 6.0;
// Clustered lighting (clusters.ts): per cluster of the view, an offset and a count of the point and spot lights that
// reach it, then the shared list of their indices into `lights`. The CLUSTER_* constants are prepended.
@group(0) @binding(12) var<storage, read> clusterLights: array<u32>;

@group(1) @binding(0) var<uniform> material: Material;
@group(1) @binding(1) var baseColorTex: texture_2d<f32>;
@group(1) @binding(2) var baseSampler: sampler;
@group(1) @binding(3) var normalTex: texture_2d<f32>;
@group(1) @binding(4) var metallicRoughnessTex: texture_2d<f32>;
@group(1) @binding(5) var occlusionTex: texture_2d<f32>;
@group(1) @binding(6) var emissiveTex: texture_2d<f32>;

// One entry per renderer (its slot, DrawList.objects), looked up through `instances` below.
@group(2) @binding(0) var<storage, read> objects: array<Object>;
// Every skinned instance's joint matrices (its palette), at the offsets in its Object's skin.
@group(2) @binding(1) var<storage, read> jointMatrices: array<mat4x4f>;
// Morph target offsets of every morphing mesh, and the morphing instances' weights (morph() in meshData.wgsl).
@group(2) @binding(2) var<storage, read> morphDeltas: array<vec4f>;
@group(2) @binding(3) var<storage, read> morphWeights: array<f32>;
// The slots this frame draws (DrawList.instances): an instance's Object is objects[instances[instance_index]].
@group(2) @binding(4) var<storage, read> instances: array<u32>;

struct VSIn {
  @location(0) position: vec3f,
  @location(1) normal: vec3f,
  @location(2) uv: vec2f,
  @builtin(vertex_index) vertex: u32,
};

struct VSOut {
  @builtin(position) clip: vec4f,
  @location(0) worldPos: vec3f,
  @location(1) normal: vec3f,
  @location(2) uv: vec2f,
  // Unjittered clip positions now and in the previous frame (fs_velocity's motion vector).
  @location(3) current: vec4f,
  @location(4) previous: vec4f,
};

@vertex
fn vs_main(in: VSIn, @builtin(instance_index) instance: u32) -> VSOut {
  let object = objects[instances[instance]];
  let m = morph(object, in.vertex, in.position, in.normal);
  return vertexOut(object, vec4f(m.position, 1.0), vec4f(m.previous, 1.0), m.normal, in.uv, windOffset(object, m.position, frame.time));
}

// Skinned meshes (the `skinned` variant): the joints move the vertex in the object's space, then it's drawn as usual.
@vertex
fn vs_skinned(in: VSIn, @location(3) joints: vec4u, @location(4) weights: vec4f, @builtin(instance_index) instance: u32) -> VSOut {
  let object = objects[instances[instance]];
  let skin = SkinIn(joints, weights);
  let m = morph(object, in.vertex, in.position, in.normal);
  let now = skinMatrix(object.skin.x, skin);
  let before = skinMatrix(object.skin.y, skin);
  return vertexOut(object, now * vec4f(m.position, 1.0), before * vec4f(m.previous, 1.0), (now * vec4f(m.normal, 0.0)).xyz, in.uv, vec3f(0.0));
}

fn skinMatrix(first: u32, skin: SkinIn) -> mat4x4f {
  let j = skin.joints + vec4u(first);
  let w = skin.weights;
  return jointMatrices[j.x] * w.x + jointMatrices[j.y] * w.y + jointMatrices[j.z] * w.z + jointMatrices[j.w] * w.w;
}

// `position` and `previous` in the object's space, now and in the previous frame (they differ when skinned).
// `sway` is a world-space offset added now and before alike (foliage wind, which motion vectors leave out).
fn vertexOut(object: Object, position: vec4f, previous: vec4f, normal: vec3f, uv: vec2f, sway: vec3f) -> VSOut {
  var out: VSOut;
  let world = object.model * position + vec4f(sway, 0.0);
  out.worldPos = world.xyz;
  out.normal = (object.normal * vec4f(normal, 0.0)).xyz;
  out.uv = uv;
  out.current = frame.viewProj * world;
  out.previous = frame.prevViewProj * (object.prevModel * previous + vec4f(sway, 0.0));
  out.clip = out.current;
  out.clip = vec4f(out.clip.xy + frame.jitter.xy * out.clip.w, out.clip.zw);
  return out;
}

fn distributionGGX(NdotH: f32, alpha: f32) -> f32 {
  let a2 = alpha * alpha;
  let d = NdotH * NdotH * (a2 - 1.0) + 1.0;
  return a2 / (PI * d * d);
}

fn geometrySmith(NdotV: f32, NdotL: f32, roughness: f32) -> f32 {
  let r = roughness + 1.0;
  let k = r * r / 8.0;
  let gv = NdotV / (NdotV * (1.0 - k) + k);
  let gl = NdotL / (NdotL * (1.0 - k) + k);
  return gv * gl;
}

fn fresnelSchlick(cosTheta: f32, F0: vec3f) -> vec3f {
  return F0 + (vec3f(1.0) - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

// PCF over a 3×3 texel area of cascade `c`; 1 where the point is outside it.
fn cascadeShadow(c: i32, worldPos: vec3f, N: vec3f, NdotL: f32) -> f32 {
  // Normal offset (in texels of this cascade, which grow with distance) reduces acne at grazing angles.
  let offsetPos = worldPos + N * frame.cascadeTexel[c] * (1.3 + 2.6 * (1.0 - NdotL));
  let lp = frame.cascades[c] * vec4f(offsetPos, 1.0);
  let ndc = lp.xyz / lp.w;
  let uv = vec2f(ndc.x * 0.5 + 0.5, -ndc.y * 0.5 + 0.5);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 || ndc.z > 1.0) {
    return 1.0;
  }
  let depth = ndc.z - frame.cascadeBias[c];
  var sum = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let o = vec2f(f32(x), f32(y)) * frame.shadowTexel;
      sum += textureSampleCompareLevel(shadowMap, shadowSampler, uv + o, c, depth);
    }
  }
  return sum / 9.0;
}

// Picks the cascade by view depth. Over the last tenth of a cascade it blends into the next one, so the change in
// sharpness has no visible seam, and the last one fades out toward the shadow distance.
fn shadowFactor(worldPos: vec3f, N: vec3f, L: vec3f) -> f32 {
  let count = i32(frame.cameraForward.w);
  let z = dot(worldPos - frame.cameraPos.xyz, frame.cameraForward.xyz);
  var c = 0;
  while (c < count - 1 && z > frame.cascadeFar[c]) {
    c++;
  }
  if (count == 0 || z > frame.cascadeFar[c]) {
    return 1.0;
  }
  let far = frame.cascadeFar[c];
  let NdotL = clamp(dot(N, L), 0.0, 1.0);
  let s = cascadeShadow(c, worldPos, N, NdotL);
  let start = select(0.0, frame.cascadeFar[max(c - 1, 0)], c > 0);
  let band = (far - start) * 0.1;
  let t = smoothstep(far - band, far, z);
  if (t <= 0.0) {
    return s;
  }
  var next = 1.0;
  if (c + 1 < count) {
    next = cascadeShadow(c + 1, worldPos, N, NdotL);
  }
  return mix(s, next, t);
}

// Shadow of a point or spot light (its first layer in params.z) at a point `dist` from it. A point light's layer is
// the cube face the point is on, in shadows.ts's order (+x, −x, +y, −y, +z, −z). The point is moved off the surface
// and toward the light by a few texels, which grow with the distance, instead of biasing the (nonlinear) depth.
fn localShadow(light: Light, worldPos: vec3f, N: vec3f, L: vec3f, dist: f32) -> f32 {
  let texel = light.params.w * dist;
  let NdotL = clamp(dot(N, L), 0.0, 1.0);
  let p = worldPos + N * texel * (1.0 + 2.0 * (1.0 - NdotL)) + L * texel * 1.5;
  var layer = i32(light.params.z);
  if (light.position.w < 1.5) {
    let d = p - light.position.xyz;
    let a = abs(d);
    if (a.x >= a.y && a.x >= a.z) {
      layer += select(1, 0, d.x > 0.0);
    } else if (a.y >= a.z) {
      layer += select(3, 2, d.y > 0.0);
    } else {
      layer += select(5, 4, d.z > 0.0);
    }
  }
  let lp = localShadowViews[layer] * vec4f(p, 1.0);
  if (lp.w <= 0.0) {
    return 1.0;
  }
  let ndc = lp.xyz / lp.w;
  let uv = vec2f(ndc.x * 0.5 + 0.5, -ndc.y * 0.5 + 0.5);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 || ndc.z > 1.0) {
    return 1.0;
  }
  let size = 1.0 / f32(textureDimensions(localShadowMap).x);
  var sum = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      sum += textureSampleCompareLevel(localShadowMap, shadowSampler, uv + vec2f(f32(x), f32(y)) * size, layer, ndc.z);
    }
  }
  return sum / 9.0;
}

// Applies a tangent-space normal `n` to N. dp* and duv* are the screen-space derivatives of the world position and the
// UV (Schüler's cotangent frame), so mirrored and rotated UV islands work without stored tangents.
fn perturbNormal(N: vec3f, dp1: vec3f, dp2: vec3f, duv1: vec2f, duv2: vec2f, n: vec3f) -> vec3f {
  let dp2perp = cross(dp2, N);
  let dp1perp = cross(N, dp1);
  // The surface gradients of u and v, times the determinant below (whose sign is restored).
  let T = dp2perp * duv1.x + dp1perp * duv2.x;
  let B = dp2perp * duv1.y + dp1perp * duv2.y;
  let len2 = max(dot(T, T), dot(B, B));
  if (len2 < 1e-30) {
    // The UVs don't vary here: there is no tangent frame.
    return N;
  }
  let s = select(-1.0, 1.0, dot(cross(dp1, dp2), N) >= 0.0) * inverseSqrt(len2);
  // Image rows run down (v grows downwards), so the map's +Y points along -v.
  return normalize(T * (s * n.x) - B * (s * n.y) + N * n.z);
}

// What a surface's shading needs from fs_main, for lightContribution().
struct Surface {
  worldPos: vec3f,
  N: vec3f,
  V: vec3f,
  albedo: vec3f,
  metallic: f32,
  roughness: f32,
  F0: vec3f,
  NdotV: f32,
};

// The cluster of the pixel at `pixel` (framebuffer coordinates) showing `worldPos` (clusters.ts's clusterAt()).
fn clusterOf(pixel: vec2f, worldPos: vec3f) -> u32 {
  let depth = max(dot(worldPos - frame.cameraPos.xyz, frame.cameraForward.xyz), 1e-6);
  let x = min(u32(pixel.x / frame.clusterTile.x), CLUSTER_X - 1u);
  let y = min(u32(pixel.y / frame.clusterTile.y), CLUSTER_Y - 1u);
  let z = u32(clamp(floor(log(depth) * frame.clusterTile.z + frame.clusterTile.w), 0.0, f32(CLUSTER_Z - 1u)));
  return (z * CLUSTER_Y + y) * CLUSTER_X + x;
}

// Light i's reflected radiance off the surface (GGX specular, Lambert diffuse), shadowed.
fn lightContribution(i: u32, s: Surface) -> vec3f {
  let light = lights[i];
  let kind = light.position.w;
  var L: vec3f;
  var dist = 0.0;
  var radiance = light.color.rgb * light.color.a;
  if (kind < 0.5) {
    L = normalize(-light.direction.xyz);
  } else {
    let toLight = light.position.xyz - s.worldPos;
    dist = length(toLight);
    L = toLight / max(dist, 1e-4);
    let range = max(light.direction.w, 1e-3);
    let falloff = clamp(1.0 - pow(dist / range, 4.0), 0.0, 1.0);
    radiance *= falloff * falloff / (dist * dist + 1.0);
    if (kind > 1.5) {
      let cd = dot(-L, normalize(light.direction.xyz));
      radiance *= smoothstep(light.params.y, light.params.x, cd);
    }
  }
  let NdotL = dot(s.N, L);
  if (NdotL <= 0.0) {
    return vec3f(0.0);
  }
  if (i32(i) == frame.shadowIndex) {
    radiance *= shadowFactor(s.worldPos, s.N, L);
  } else if (light.params.z >= 0.0) {
    radiance *= localShadow(light, s.worldPos, s.N, L, dist);
  }
  let H = normalize(s.V + L);
  let NdotH = max(dot(s.N, H), 0.0);
  let HdotV = max(dot(H, s.V), 0.0);
  let D = distributionGGX(NdotH, s.roughness * s.roughness);
  let G = geometrySmith(s.NdotV, NdotL, s.roughness);
  let F = fresnelSchlick(HdotV, s.F0);
  let specular = D * G * F / (4.0 * s.NdotV * NdotL + 1e-4);
  let kd = (vec3f(1.0) - F) * (1.0 - s.metallic);
  return (kd * s.albedo / PI + specular) * radiance * NdotL;
}

@fragment
fn fs_main(in: VSOut, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4f {
  return applyFog(shade(in, frontFacing), in.worldPos, material.maps.w > 0.5);
}

struct VelocityOut {
  @location(0) color: vec4f,
  // How far the surface moved on screen since the previous frame, in UV units (the TAA pass reprojects by it).
  @location(1) velocity: vec2f,
};

// The main pass with temporal antialiasing: also writes the motion vector.
@fragment
fn fs_velocity(in: VSOut, @builtin(front_facing) frontFacing: bool) -> VelocityOut {
  var out: VelocityOut;
  out.color = applyFog(shade(in, frontFacing), in.worldPos, material.maps.w > 0.5);
  let now = in.current.xy / in.current.w;
  let before = in.previous.xy / max(in.previous.w, 1e-6);
  out.velocity = (now - before) * vec2f(0.5, -0.5);
  return out;
}

fn shade(in: VSOut, frontFacing: bool) -> vec4f {
  // Samples and derivatives need uniform control flow, so they all come before any branch.
  let tex = textureSample(baseColorTex, baseSampler, in.uv);
  let normalSample = textureSample(normalTex, baseSampler, in.uv).xyz;
  let mr = textureSample(metallicRoughnessTex, baseSampler, in.uv);
  let ao = textureSample(occlusionTex, baseSampler, in.uv).r;
  let emissiveSample = textureSample(emissiveTex, baseSampler, in.uv).rgb;
  let dp1 = dpdx(in.worldPos);
  let dp2 = dpdy(in.worldPos);
  let duv1 = dpdx(in.uv);
  let duv2 = dpdy(in.uv);

  let base = material.baseColor * tex;
  if (material.params.z > 0.0 && base.a < material.params.z) {
    discard;
  }
  let emissive = material.emissive.rgb * emissiveSample;
  // Opaque surfaces cover the pixel; blended ones hand their opacity to the blend state.
  let alpha = mix(1.0, base.a, material.maps.z);
  if (material.params.y > 0.5) {
    return vec4f(base.rgb + emissive, alpha);
  }

  var N = normalize(in.normal);
  if (!frontFacing) {
    N = -N;
  }
  if (material.params.w > 0.5) {
    let n = (normalSample * 2.0 - 1.0) * vec3f(material.maps.x, material.maps.x, 1.0);
    N = perturbNormal(N, dp1, dp2, duv1, duv2, normalize(n));
  }
  let metallic = clamp(material.emissive.w * mr.b, 0.0, 1.0);
  let roughness = clamp(material.params.x * mr.g, 0.04, 1.0);
  let occlusion = mix(1.0, ao, material.maps.y);
  return lit(in, N, base.rgb, metallic, roughness, occlusion, emissive, alpha);
}

// A surface's color under the frame's lights and its sky (or ambient light), given what it's made of there.
fn lit(in: VSOut, N: vec3f, albedo: vec3f, metallic: f32, roughness: f32, occlusion: f32, emissive: vec3f, alpha: f32) -> vec4f {
  let V = normalize(frame.cameraPos.xyz - in.worldPos);
  let F0 = mix(vec3f(0.04), albedo, metallic);
  let NdotV = max(dot(N, V), 1e-4);

  var Lo = vec3f(0.0);
  let surface = Surface(in.worldPos, N, V, albedo, metallic, roughness, F0, NdotV);
  let count = min(frame.lightCount, arrayLength(&lights));
  // Directional lights light every pixel; the rest only where their cluster lists them.
  let directional = min(frame.clusterInfo.x, count);
  for (var i = 0u; i < directional; i++) {
    Lo += lightContribution(i, surface);
  }
  let cluster = clusterOf(in.clip.xy, in.worldPos);
  let first = CLUSTER_HEADER + clusterLights[cluster * 2u];
  let listed = clusterLights[cluster * 2u + 1u];
  for (var k = 0u; k < listed; k++) {
    let i = clusterLights[first + k];
    if (i < count) {
      Lo += lightContribution(i, surface);
    }
  }

  let Fa = F0 + (max(vec3f(1.0 - roughness), F0) - F0) * pow(1.0 - NdotV, 5.0);
  let R = reflect(-V, N);
  var ambientDiffuse: vec3f;
  var ambientSpecular: vec3f;
  if (frame.sky.x > 0.5) {
    // The sky lights the scene (split sum): diffuse from its irradiance around the normal, specular from it prefiltered
    // to this roughness in the reflected direction, times the BRDF's scale and bias to F0.
    let strength = frame.sky.y;
    let irradiance = textureSampleLevel(irradianceMap, envSampler, N, 0.0).rgb;
    let prefiltered = textureSampleLevel(specularMap, envSampler, R, roughness * (SPECULAR_LEVELS - 1.0)).rgb;
    let brdf = textureSampleLevel(brdfLut, envSampler, vec2f(NdotV, roughness), 0.0).rg;
    ambientDiffuse = irradiance * strength * albedo * (vec3f(1.0) - Fa) * (1.0 - metallic);
    ambientSpecular = prefiltered * strength * (F0 * brdf.x + brdf.y);
  } else {
    // Hemispheric ambient diffuse: brighter from above.
    let hemi = mix(0.55, 1.0, N.y * 0.5 + 0.5);
    ambientDiffuse = frame.ambient.rgb * hemi * albedo * (vec3f(1.0) - Fa) * (1.0 - metallic);
    // Cheap environment specular: reflect into a sky/ground gradient so metals
    // aren't black without image-based lighting. Rough surfaces see a blurrier,
    // dimmer environment.
    let sky = mix(vec3f(0.18, 0.17, 0.16), vec3f(1.6, 1.7, 1.9), smoothstep(-0.3, 0.7, R.y));
    let env = mix(sky, vec3f(0.8), roughness * roughness);
    ambientSpecular = frame.ambient.rgb * env * Fa * (1.0 - 0.6 * roughness) * 2.5;
  }
  let color = Lo + (ambientDiffuse + ambientSpecular) * occlusion + emissive;
  return vec4f(color, alpha);
}

// ---- the terrain variant: its own group 1 (terrain.ts's splat layers), the same vertex stage and lighting.
// These share group 1's binding numbers with the material's above; no entry point uses both.

struct TerrainLayers {
  // Per layer: rgb = linear color (times its texture), a = roughness.
  colors: array<vec4f, 4>,
  // Per layer: texture repeats across the terrain (its size over the layer's tile).
  repeats: vec4f,
  // x = the terrain's resolution (cells along a side; the splat map has a texel per grid point).
  info: vec4u,
};

@group(1) @binding(0) var<uniform> terrainLayers: TerrainLayers;
@group(1) @binding(1) var splatMap: texture_2d<f32>;
@group(1) @binding(2) var terrainSampler: sampler;
@group(1) @binding(3) var layer0: texture_2d<f32>;
@group(1) @binding(4) var layer1: texture_2d<f32>;
@group(1) @binding(5) var layer2: texture_2d<f32>;
@group(1) @binding(6) var layer3: texture_2d<f32>;

// The terrain's chunks carry uv 0…1 across the whole terrain.
fn shadeTerrain(in: VSOut, frontFacing: bool) -> vec4f {
  let n = f32(terrainLayers.info.x);
  // Grid point k sits at uv k / n; its texel's center at (k + 0.5) / (n + 1).
  let w = textureSample(splatMap, terrainSampler, (in.uv * n + 0.5) / (n + 1.0));
  let r = terrainLayers.repeats;
  let t0 = textureSample(layer0, terrainSampler, in.uv * r.x).rgb;
  let t1 = textureSample(layer1, terrainSampler, in.uv * r.y).rgb;
  let t2 = textureSample(layer2, terrainSampler, in.uv * r.z).rgb;
  let t3 = textureSample(layer3, terrainSampler, in.uv * r.w).rgb;
  let ws = w / max(w.x + w.y + w.z + w.w, 1e-4);
  let c = terrainLayers.colors;
  let albedo = ws.x * c[0].rgb * t0 + ws.y * c[1].rgb * t1 + ws.z * c[2].rgb * t2 + ws.w * c[3].rgb * t3;
  let roughness = clamp(dot(ws, vec4f(c[0].a, c[1].a, c[2].a, c[3].a)), 0.04, 1.0);
  var N = normalize(in.normal);
  if (!frontFacing) {
    N = -N;
  }
  return lit(in, N, albedo, 0.0, roughness, 1.0, vec3f(0.0), 1.0);
}

@fragment
fn fs_terrain(in: VSOut, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4f {
  return applyFog(shadeTerrain(in, frontFacing), in.worldPos, false);
}

@fragment
fn fs_terrain_velocity(in: VSOut, @builtin(front_facing) frontFacing: bool) -> VelocityOut {
  var out: VelocityOut;
  out.color = applyFog(shadeTerrain(in, frontFacing), in.worldPos, false);
  let now = in.current.xy / in.current.w;
  let before = in.previous.xy / max(in.previous.w, 1e-6);
  out.velocity = (now - before) * vec2f(0.5, -0.5);
  return out;
}
