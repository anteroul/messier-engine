// Radiance .hdr (RGBE) images: the usual format for HDR sky panoramas. Decoded to linear float RGBA, which the
// renderer uploads as rgba16float (Texture.hdr), so a sun or moon in the image keeps its real brightness.

/** Linear RGBA floats, row by row from the top. */
export interface HdrImage {
  width: number;
  height: number;
  data: Float32Array<ArrayBuffer>;
}

/**
 * Decodes a Radiance .hdr file: the text header, a `-Y height +X width` resolution line, then RGBE pixels, either flat
 * or run-length encoded per scanline and channel (the "new" encoding every current writer uses). Throws on anything
 * else (other orientations, the old run-length encoding, XYZE).
 */
export function decodeHDR(bytes: Uint8Array): HdrImage {
  let pos = 0;
  const line = (): string => {
    let s = '';
    while (pos < bytes.length && bytes[pos] !== 0x0a) s += String.fromCharCode(bytes[pos++]);
    if (pos >= bytes.length) throw new Error('HDR: the header has no end');
    pos++;
    return s;
  };
  const magic = line();
  if (!magic.startsWith('#?')) throw new Error('HDR: not a Radiance file');
  for (let l = line(); l !== ''; l = line()) {
    if (l.startsWith('FORMAT=') && l.trim() !== 'FORMAT=32-bit_rle_rgbe') throw new Error(`HDR: unsupported ${l.trim()}`);
  }
  const size = /^-Y (\d+) \+X (\d+)$/.exec(line().trim());
  if (!size) throw new Error('HDR: only top-down, left-to-right images (-Y h +X w) are supported');
  const height = Number(size[1]), width = Number(size[2]);
  if (!width || !height || width > 32768 || height > 32768) throw new Error('HDR: bad image size');

  const rgbe = new Uint8Array(width * height * 4);
  const scan = new Uint8Array(width * 4);
  for (let y = 0; y < height; y++) {
    const rle = width >= 8 && width < 32768 && bytes[pos] === 2 && bytes[pos + 1] === 2 && ((bytes[pos + 2] << 8) | bytes[pos + 3]) === width && !(bytes[pos + 2] & 0x80);
    if (!rle) {
      // Flat pixels (or a file too narrow to encode).
      if (pos + width * 4 > bytes.length) throw new Error('HDR: the pixels end early');
      rgbe.set(bytes.subarray(pos, pos + width * 4), y * width * 4);
      pos += width * 4;
      continue;
    }
    pos += 4;
    // Each channel separately: a byte over 128 is a run of the next byte, one at or under 128 that many literal bytes.
    for (let c = 0; c < 4; c++) {
      let x = 0;
      while (x < width) {
        if (pos >= bytes.length) throw new Error('HDR: the pixels end early');
        let n = bytes[pos++];
        if (n > 128) {
          n -= 128;
          if (n > width - x) throw new Error('HDR: a run overflows its scanline');
          const v = bytes[pos++];
          for (let k = 0; k < n; k++) scan[(x++) * 4 + c] = v;
        } else {
          if (n === 0 || n > width - x || pos + n > bytes.length) throw new Error('HDR: bad scanline data');
          for (let k = 0; k < n; k++) scan[(x++) * 4 + c] = bytes[pos++];
        }
      }
    }
    rgbe.set(scan, y * width * 4);
  }

  const data = new Float32Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const e = rgbe[i * 4 + 3];
    // Mantissas share the exponent: value = m · 2^(e − 136). e = 0 is black.
    const f = e ? 2 ** (e - 136) : 0;
    data[i * 4] = rgbe[i * 4] * f;
    data[i * 4 + 1] = rgbe[i * 4 + 1] * f;
    data[i * 4 + 2] = rgbe[i * 4 + 2] * f;
    data[i * 4 + 3] = 1;
  }
  return { width, height, data };
}

/**
 * Encodes linear RGB as a Radiance .hdr file, its scanlines run-length encoded per channel (flat when the image is too
 * narrow or too wide for that encoding): for tests and generated skies.
 */
export function encodeHDR(image: HdrImage): Uint8Array<ArrayBuffer> {
  const { width, height, data } = image;
  const header = new TextEncoder().encode(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`);
  const rgbe = new Uint8Array(width * 4);
  const rle = width >= 8 && width < 32768;
  const out: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4, o = x * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const m = Math.max(r, g, b);
      if (!(m >= 1e-32)) {
        rgbe.fill(0, o, o + 4);
        continue;
      }
      // frexp: m = mantissa · 2^e with the mantissa in [0.5, 1).
      const e = Math.floor(Math.log2(m)) + 1;
      const scale = 256 / 2 ** e;
      rgbe[o] = Math.min(255, Math.floor(r * scale));
      rgbe[o + 1] = Math.min(255, Math.floor(g * scale));
      rgbe[o + 2] = Math.min(255, Math.floor(b * scale));
      rgbe[o + 3] = Math.min(255, Math.max(0, e + 128));
    }
    if (!rle) {
      for (const v of rgbe) out.push(v);
      continue;
    }
    out.push(2, 2, width >> 8, width & 0xff);
    for (let c = 0; c < 4; c++) {
      let x = 0;
      while (x < width) {
        // A run of at least four equal bytes is worth a run packet (up to 127); otherwise literals up to the next one.
        let run = 1;
        while (x + run < width && run < 127 && rgbe[(x + run) * 4 + c] === rgbe[x * 4 + c]) run++;
        if (run >= 4) {
          out.push(128 + run, rgbe[x * 4 + c]);
          x += run;
          continue;
        }
        let n = 0;
        while (x + n < width && n < 128) {
          let ahead = 1;
          while (x + n + ahead < width && ahead < 4 && rgbe[(x + n + ahead) * 4 + c] === rgbe[(x + n) * 4 + c]) ahead++;
          if (ahead >= 4) break;
          n++;
        }
        out.push(n);
        for (let k = 0; k < n; k++) out.push(rgbe[(x + k) * 4 + c]);
        x += n;
      }
    }
  }
  const result = new Uint8Array(header.length + out.length);
  result.set(header);
  result.set(out, header.length);
  return result;
}

/** Float to IEEE half-float bits (round to nearest; overflow to infinity, tiny values to zero or subnormals). */
export function toHalf(v: number): number {
  const f = new Float32Array([v]);
  const x = new Uint32Array(f.buffer)[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x7fffff;
  if (((x >>> 23) & 0xff) === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  if (exp >= 0x1f) return sign | 0x7c00;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant |= 0x800000;
    const shift = 14 - exp;
    return sign | ((mant + (1 << (shift - 1))) >>> shift);
  }
  const h = sign | (exp << 10) | (mant >>> 13);
  // Round to nearest (a carry into the exponent is right: it rounds up to the next power of two).
  return h + ((mant >>> 12) & 1);
}
