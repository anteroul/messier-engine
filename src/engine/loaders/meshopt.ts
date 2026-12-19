// EXT_meshopt_compression: the glTF extension that gltfpack and other modern tools use to shrink geometry. Our own
// decoder of its three bitstreams and filters (the extension's Appendix A and B), so the engine keeps a single runtime
// dependency. Plain TypeScript, no DOM: the glTF loader decodes each compressed buffer view into a buffer of its own.

export type MeshoptMode = 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';
export type MeshoptFilter = 'NONE' | 'OCTAHEDRAL' | 'QUATERNION' | 'EXPONENTIAL';

/** Decodes `count` elements of `stride` bytes from a compressed buffer view's bytes, then applies its filter. */
export function decodeMeshopt(source: Uint8Array, count: number, stride: number, mode: MeshoptMode, filter: MeshoptFilter = 'NONE'): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(count * stride);
  if (mode === 'ATTRIBUTES') {
    if (stride % 4 !== 0 || stride > 256 || stride === 0) throw new Error(`meshopt: bad attribute stride ${stride}`);
    decodeVertexBuffer(out, count, stride, source);
  } else {
    if (stride !== 2 && stride !== 4) throw new Error(`meshopt: index stride must be 2 or 4, not ${stride}`);
    if (filter !== 'NONE') throw new Error('meshopt: index data can\'t be filtered');
    if (mode === 'TRIANGLES') decodeIndexBuffer(out, count, stride, source);
    else if (mode === 'INDICES') decodeIndexSequence(out, count, stride, source);
    else throw new Error(`meshopt: unknown mode ${mode as string}`);
  }
  if (filter === 'OCTAHEDRAL') filterOctahedral(out, count, stride);
  else if (filter === 'QUATERNION') filterQuaternion(out, count, stride);
  else if (filter === 'EXPONENTIAL') filterExponential(out, count, stride);
  else if (filter !== 'NONE') throw new Error(`meshopt: unknown filter ${filter as string}`);
  return out;
}

// ---- Mode 0: attributes

const VERTEX_HEADER = 0xa0;
/** The tail: the baseline element (the stream's last `stride` bytes), padded to at least this many bytes. */
const TAIL_MIN = 32;

const unzigzag8 = (v: number) => ((v & 1) !== 0 ? ~(v >>> 1) : v >>> 1) & 0xff;

function decodeVertexBuffer(out: Uint8Array, count: number, stride: number, data: Uint8Array): void {
  if (data[0] !== VERTEX_HEADER) throw new Error(`meshopt: attribute stream header 0x${data[0]?.toString(16)} (expected 0xa0)`);
  const tailSize = Math.max(TAIL_MIN, stride);
  if (data.length < 1 + tailSize) throw new Error('meshopt: attribute stream too short');
  const end = data.length - tailSize;
  // Each byte position's previous value: starts as the baseline element.
  const last = data.slice(data.length - stride);
  const blockMax = Math.min((8192 / stride) & ~15, 256);
  const deltas = new Uint8Array(256);
  let pos = 1;
  for (let first = 0; first < count; first += blockMax) {
    const elements = Math.min(count - first, blockMax);
    const groups = (elements + 15) >> 4;
    const headerBytes = (groups + 3) >> 2;
    for (let k = 0; k < stride; k++) {
      if (pos + headerBytes > end) throw new Error('meshopt: attribute stream ends early');
      const header = pos;
      pos += headerBytes;
      for (let g = 0; g < groups; g++) {
        const bits = (data[header + (g >> 2)] >> ((g & 3) * 2)) & 3;
        const d = g * 16;
        if (bits === 0) {
          deltas.fill(0, d, d + 16);
        } else if (bits === 3) {
          if (pos + 16 > end) throw new Error('meshopt: attribute stream ends early');
          deltas.set(data.subarray(pos, pos + 16), d);
          pos += 16;
        } else {
          // Sentinel packing, most significant first within each byte; an all-ones value means "the next explicit byte".
          const width = bits === 1 ? 2 : 4;
          const packed = bits === 1 ? 4 : 8;
          if (pos + packed > end) throw new Error('meshopt: attribute stream ends early');
          let extra = pos + packed;
          const sentinel = (1 << width) - 1;
          for (let i = 0; i < 16; i++) {
            const bit = i * width;
            const v = (data[pos + (bit >> 3)] >> (8 - width - (bit & 7))) & sentinel;
            if (v === sentinel) {
              if (extra >= end) throw new Error('meshopt: attribute stream ends early');
              deltas[d + i] = data[extra++];
            } else deltas[d + i] = v;
          }
          pos = extra;
        }
      }
      let prev = last[k];
      for (let i = 0; i < elements; i++) {
        prev = (prev + unzigzag8(deltas[i])) & 0xff;
        out[(first + i) * stride + k] = prev;
      }
      last[k] = prev;
    }
  }
  if (pos !== end) throw new Error('meshopt: attribute stream has extra data');
}

// ---- Mode 1: triangles

const INDEX_HEADER = 0xe1;
const SEQUENCE_HEADER = 0xd1;

function readVarint(data: Uint8Array, at: { pos: number }, end: number): number {
  let v = 0, shift = 0;
  for (let i = 0; i < 5; i++) {
    if (at.pos >= end) throw new Error('meshopt: index stream ends early');
    const b = data[at.pos++];
    v |= (b & 0x7f) << shift;
    if (b < 0x80) return v >>> 0;
    shift += 7;
  }
  throw new Error('meshopt: bad varint');
}

function writeIndex(out: Uint8Array, stride: number, i: number, v: number): void {
  const o = i * stride;
  out[o] = v & 0xff;
  out[o + 1] = (v >>> 8) & 0xff;
  if (stride === 4) {
    out[o + 2] = (v >>> 16) & 0xff;
    out[o + 3] = (v >>> 24) & 0xff;
  }
}

function decodeIndexBuffer(out: Uint8Array, count: number, stride: number, data: Uint8Array): void {
  if (count % 3 !== 0) throw new Error('meshopt: triangle index count must be a multiple of 3');
  if (data[0] !== INDEX_HEADER) throw new Error(`meshopt: triangle stream header 0x${data[0]?.toString(16)} (expected 0xe1)`);
  const triangles = count / 3;
  if (data.length < 1 + triangles + 16) throw new Error('meshopt: triangle stream too short');
  const codeaux = data.length - 16;
  const at = { pos: 1 + triangles };
  // FIFOs as rings: `edgeHead` / `vertexHead` is where the next entry goes; entry 0 is the one before it.
  const edges = new Uint32Array(32);
  const vertices = new Uint32Array(16);
  let edgeHead = 0, vertexHead = 0;
  let next = 0, last = 0;
  const edgeA = (x: number) => edges[((edgeHead - 1 - x) & 15) * 2];
  const edgeB = (x: number) => edges[((edgeHead - 1 - x) & 15) * 2 + 1];
  const vertex = (y: number) => vertices[(vertexHead - 1 - y) & 15];
  const pushEdge = (a: number, b: number) => {
    edges[edgeHead * 2] = a;
    edges[edgeHead * 2 + 1] = b;
    edgeHead = (edgeHead + 1) & 15;
  };
  const pushVertex = (v: number) => {
    vertices[vertexHead] = v;
    vertexHead = (vertexHead + 1) & 15;
  };
  const decodeIndex = (v: number) => {
    const delta = (v & 1) !== 0 ? ~(v >>> 1) : v >>> 1;
    last = (last + delta) >>> 0;
    return last;
  };
  for (let t = 0; t < triangles; t++) {
    const code = data[1 + t];
    const x = code >> 4, y = code & 15;
    let a: number, b: number, c: number;
    if (x < 15) {
      // A recent edge and a third vertex.
      a = edgeA(x);
      b = edgeB(x);
      if (y === 0) {
        c = next++;
        pushVertex(c);
      } else if (y < 13) {
        c = vertex(y);
      } else if (y < 15) {
        c = last = (y === 13 ? last - 1 : last + 1) >>> 0;
        pushVertex(c);
      } else {
        c = decodeIndex(readVarint(data, at, codeaux));
        pushVertex(c);
      }
      pushEdge(c, b);
      pushEdge(a, c);
    } else if (y < 14) {
      // Three vertices through the codeaux table: a new one, then each new or recent.
      const aux = data[codeaux + y];
      const z = aux >> 4, w = aux & 15;
      a = next++;
      b = z === 0 ? next++ : vertex(z - 1);
      c = w === 0 ? next++ : vertex(w - 1);
      pushVertex(a);
      if (z === 0) pushVertex(b);
      if (w === 0) pushVertex(c);
      pushEdge(b, a);
      pushEdge(c, b);
      pushEdge(a, c);
    } else {
      // An explicit triangle.
      if (at.pos >= codeaux) throw new Error('meshopt: triangle stream ends early');
      const aux = data[at.pos++];
      if (aux === 0) next = 0;
      const z = aux >> 4, w = aux & 15;
      a = y === 14 ? next++ : decodeIndex(readVarint(data, at, codeaux));
      b = z === 0 ? next++ : z < 15 ? vertex(z - 1) : decodeIndex(readVarint(data, at, codeaux));
      c = w === 0 ? next++ : w < 15 ? vertex(w - 1) : decodeIndex(readVarint(data, at, codeaux));
      pushVertex(a);
      if (z === 0 || z === 15) pushVertex(b);
      if (w === 0 || w === 15) pushVertex(c);
      pushEdge(b, a);
      pushEdge(c, b);
      pushEdge(a, c);
    }
    writeIndex(out, stride, t * 3, a);
    writeIndex(out, stride, t * 3 + 1, b);
    writeIndex(out, stride, t * 3 + 2, c);
  }
  if (at.pos !== codeaux) throw new Error('meshopt: triangle stream has extra data');
}

// ---- Mode 2: indices

function decodeIndexSequence(out: Uint8Array, count: number, stride: number, data: Uint8Array): void {
  if (data[0] !== SEQUENCE_HEADER) throw new Error(`meshopt: index sequence header 0x${data[0]?.toString(16)} (expected 0xd1)`);
  if (data.length < 1 + count + 4) throw new Error('meshopt: index sequence too short');
  const end = data.length - 4;
  const at = { pos: 1 };
  const last = [0, 0];
  for (let i = 0; i < count; i++) {
    const v = readVarint(data, at, end);
    const baseline = v & 1;
    const delta = (v & 2) !== 0 ? ~(v >>> 2) : v >>> 2;
    last[baseline] = (last[baseline] + delta) >>> 0;
    writeIndex(out, stride, i, last[baseline]);
  }
  if (at.pos !== end) throw new Error('meshopt: index sequence has extra data');
}

// ---- filters (in place, over the decoded elements)

/** C's copysign: the magnitude of `m` with the sign of `s` (−0 counts as negative). */
const copysign = (m: number, s: number) => (s < 0 || Object.is(s, -0) ? -Math.abs(m) : Math.abs(m));

function filterOctahedral(out: Uint8Array, count: number, stride: number): void {
  if (stride !== 4 && stride !== 8) throw new Error('meshopt: the octahedral filter needs a stride of 4 or 8');
  const wide = stride === 8;
  const view = wide ? new Int16Array(out.buffer, out.byteOffset, count * 4) : new Int8Array(out.buffer, out.byteOffset, count * 4);
  const max = wide ? 32767 : 127;
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    const one = view[o + 2];
    let x = view[o] / one, y = view[o + 1] / one;
    const z = 1 - Math.abs(x) - Math.abs(y);
    // Octahedral fixup for the negative hemisphere.
    const t = Math.min(z, 0);
    x -= copysign(t, x);
    y -= copysign(t, y);
    const len = Math.hypot(x, y, z) || 1;
    view[o] = Math.round((x / len) * max);
    view[o + 1] = Math.round((y / len) * max);
    view[o + 2] = Math.round((z / len) * max);
  }
}

function filterQuaternion(out: Uint8Array, count: number, stride: number): void {
  if (stride !== 8) throw new Error('meshopt: the quaternion filter needs a stride of 8');
  const view = new Int16Array(out.buffer, out.byteOffset, count * 4);
  const range = 1 / Math.SQRT2;
  const q = [0, 0, 0, 0];
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    const one = view[o + 3] | 3;
    const x = (view[o] / one) * range, y = (view[o + 1] / one) * range, z = (view[o + 2] / one) * range;
    const w = Math.sqrt(Math.max(0, 1 - x * x - y * y - z * z));
    const maxcomp = view[o + 3] & 3;
    q[(maxcomp + 1) % 4] = Math.round(x * 32767);
    q[(maxcomp + 2) % 4] = Math.round(y * 32767);
    q[(maxcomp + 3) % 4] = Math.round(z * 32767);
    q[maxcomp] = Math.round(w * 32767);
    for (let k = 0; k < 4; k++) view[o + k] = q[k];
  }
}

function filterExponential(out: Uint8Array, count: number, stride: number): void {
  if (stride % 4 !== 0) throw new Error('meshopt: the exponential filter needs a stride divisible by 4');
  const ints = new Int32Array(out.buffer, out.byteOffset, (count * stride) / 4);
  const floats = new Float32Array(out.buffer, out.byteOffset, (count * stride) / 4);
  for (let i = 0; i < ints.length; i++) {
    const v = ints[i];
    const e = v >> 24;
    const m = (v << 8) >> 8;
    floats[i] = 2 ** e * m;
  }
}
