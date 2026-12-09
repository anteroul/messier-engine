// PNG encoding and decoding without dependencies, through the platform's zlib (CompressionStream), which browsers and
// Node both have. The command line writes screenshots with it and decodes project textures for them (Node has no
// image decoder). Decoding covers the whole format: every color type and bit depth, palettes with transparency, and
// interlacing.

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

export interface RGBAImage {
  width: number;
  height: number;
  /** RGBA, 8 bits per channel, rows top to bottom. */
  data: Uint8Array<ArrayBuffer>;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function zlib(data: Uint8Array<ArrayBuffer>, mode: 'compress' | 'decompress'): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([data]).stream().pipeThrough(mode === 'compress' ? new CompressionStream('deflate') : new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Is it a PNG file (by its signature)? */
export function isPNG(bytes: Uint8Array): boolean {
  return bytes.length > 8 && SIGNATURE.every((b, i) => bytes[i] === b);
}

/** Encodes RGBA pixels (rows top to bottom) as a PNG, picking each row's filter by the usual sum-of-differences heuristic. */
export async function encodePNG(width: number, height: number, rgba: Uint8Array | Uint8ClampedArray): Promise<Uint8Array<ArrayBuffer>> {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  const candidate = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    let bestScore = Infinity;
    let bestFilter = 0;
    for (let filter = 0; filter < 5; filter++) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const x = rgba[row + i];
        const a = i >= 4 ? rgba[row + i - 4] : 0;
        const b = y > 0 ? rgba[row - stride + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[row - stride + i - 4] : 0;
        const v = (x - (filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c))) & 255;
        candidate[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = filter;
        best.set(candidate);
      }
    }
    raw[y * (stride + 1)] = bestFilter;
    raw.set(best, y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = await zlib(raw, 'compress');
  return concat([new Uint8Array(SIGNATURE), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))]);
}

function chunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// Adam7 passes: x start, y start, x step, y step.
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

/** Decodes a PNG to 8-bit RGBA. Throws on files that aren't valid PNGs. */
export async function decodePNG(bytes: Uint8Array): Promise<RGBAImage> {
  if (!isPNG(bytes)) throw new Error('Not a PNG file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0, height = 0, depth = 0, colorType = 0, interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  for (let at = 8; at + 8 <= bytes.length; ) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (data.length < length) throw new Error('PNG file is truncated');
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      depth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + length;
  }
  const channels = CHANNELS[colorType];
  if (!width || !height || !channels || ![1, 2, 4, 8, 16].includes(depth)) throw new Error('Unsupported or invalid PNG header');
  if (colorType === 3 && !palette) throw new Error('PNG palette is missing');
  const raw = await zlib(concat(idat), 'decompress');
  const out = new Uint8Array(width * height * 4);
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const max = (1 << Math.min(depth, 8)) - 1;
  let offset = 0;

  // One (sub)image: unfilters its rows and writes each pixel to the output at (x0 + x*dx, y0 + y*dy).
  const image = (w: number, h: number, x0: number, y0: number, dx: number, dy: number) => {
    if (!w || !h) return;
    const stride = Math.ceil((w * bitsPerPixel) / 8);
    let prev = new Uint8Array(stride);
    for (let y = 0; y < h; y++) {
      const filter = raw[offset];
      const row = raw.slice(offset + 1, offset + 1 + stride);
      if (row.length < stride) throw new Error('PNG image data is truncated');
      offset += stride + 1;
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        if (filter === 1) row[i] += a;
        else if (filter === 2) row[i] += b;
        else if (filter === 3) row[i] += (a + b) >> 1;
        else if (filter === 4) row[i] += paeth(a, b, c);
        else if (filter !== 0) throw new Error(`Bad PNG filter ${filter}`);
      }
      prev = row;
      for (let x = 0; x < w; x++) {
        const o = ((y0 + y * dy) * width + x0 + x * dx) * 4;
        const sample = (ch: number): number => {
          if (depth === 16) return row[(x * channels + ch) * 2];
          if (depth === 8) return row[x * channels + ch];
          const bit = (x * channels + ch) * depth;
          return (row[bit >> 3] >> (8 - depth - (bit & 7))) & max;
        };
        const sample16 = (ch: number) => (depth === 16 ? (row[(x * channels + ch) * 2] << 8) | row[(x * channels + ch) * 2 + 1] : sample(ch));
        const scale = (s: number) => (depth < 8 ? Math.round((s * 255) / max) : s);
        if (colorType === 3) {
          const i = sample(0);
          out[o] = palette![i * 3];
          out[o + 1] = palette![i * 3 + 1];
          out[o + 2] = palette![i * 3 + 2];
          out[o + 3] = trns && i < trns.length ? trns[i] : 255;
        } else if (colorType === 0 || colorType === 4) {
          const g = scale(sample(0));
          out[o] = out[o + 1] = out[o + 2] = g;
          out[o + 3] = colorType === 4 ? sample(1) : trns && trns.length >= 2 && sample16(0) === ((trns[0] << 8) | trns[1]) ? 0 : 255;
        } else {
          out[o] = sample(0);
          out[o + 1] = sample(1);
          out[o + 2] = sample(2);
          const transparent = colorType === 2 && trns && trns.length >= 6 && [0, 1, 2].every((ch) => sample16(ch) === ((trns![ch * 2] << 8) | trns![ch * 2 + 1]));
          out[o + 3] = colorType === 6 ? sample(3) : transparent ? 0 : 255;
        }
      }
    }
  };

  if (interlace === 1) {
    for (const [x0, y0, dx, dy] of ADAM7) image(Math.ceil((width - x0) / dx), Math.ceil((height - y0) / dy), x0, y0, dx, dy);
  } else image(width, height, 0, 0, 1, 1);
  return { width, height, data: out };
}
